import type { Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { test, expect, loginAsAdmin, loginAsUser } from './fixtures';

/**
 * 筛选工具条观感统一（对齐 ModelManage 的 .mm-filters / Channels 的 .ch-filters）。
 *
 * 起因：日志与审计页的筛选区原是 `Card` 内的 auto-fill 网格（控件 40px 高、
 * datetime-local/select 高度各异、按钮另起一行）—— 「高度参差、不居中」。
 *
 * 本用例锁的是**结构性不变量**（不锁像素级视觉）：容器单行 + align-items:center、
 * 筛选输入框在同一断点保持等高，窄屏增加触控高度。像素微调不应让本用例红，
 * 但「谁把 40px 的全尺寸 input 又塞回来」必须红。
 */

/** 取 computed 值（避免 toHaveCSS 的字符串格式差异） */
async function cssOf(locator: import('@playwright/test').Locator, prop: string): Promise<string> {
  return locator.evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);
}

async function openAdvancedFilters(page: Page): Promise<void> {
  const toggle = page.getByRole('button', { name: '筛选', exact: true });
  const mobile = page.viewportSize()!.width <= 767;
  await expect(toggle).toHaveAttribute('aria-expanded', String(!mobile));
  if (mobile) {
    await expect(page.locator('.lg-filters')).toBeHidden();
    await expect(page.getByRole('textbox', { name: '关键词' })).toBeVisible();
    await expect(page.getByRole('button', { name: '查询', exact: true })).toBeVisible();
    await toggle.click();
  }
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
}

test.describe('筛选工具条观感统一', () => {
  test('日志与审计：工具条对齐 + 响应式控件 + 状态分段触发查询', async ({ page, pageErrors }) => {
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/logs');

    await openAdvancedFilters(page);
    const bar = page.locator('.lg-filters');
    await expect(bar).toBeVisible();

    // 单行 + 垂直居中（旧版是 Card 内 auto-fill 网格，不存在 .lg-filters）
    expect((await cssOf(bar, 'display')).trim()).toBe('flex');
    expect((await cssOf(bar, 'align-items')).trim()).toBe('center');

    // 状态：分段控件。v3.5.1 起页面上有两组 .lg-seg-btn —— 时间范围（7 档 chips）
    // 与状态筛选（3 档），所以必须按 aria-label 限定到状态那一组；首档文案也从
    // 「全部」改为「全部状态」。
    const statusSeg = bar.locator('.lg-seg[aria-label="状态筛选"]');
    await expect(statusSeg.locator('.lg-seg-btn')).toHaveText(['全部状态', '成功', '失败']);

    // 桌面使用紧凑输入框，手机增大点击区域
    const heights = await bar.locator('.form-input').evaluateAll((els) =>
      els.map((el) => getComputedStyle(el).height));
    expect(heights.length).toBeGreaterThan(0);
    expect(new Set(heights)).toEqual(new Set([page.viewportSize()!.width <= 767 ? '42px' : '34px']));

    // 右侧计数（复用 i18n「共 {{count}} 条」）
    await expect(page.locator('.lg-filters-count')).toContainText('条');

    // 点「失败」→ 点「查询」→ GET /api/logs/requests 带 status=error
    await statusSeg.locator('.lg-seg-btn', { hasText: '失败' }).click();
    await expect(statusSeg.locator('.lg-seg-btn.active')).toHaveText('失败');
    const [req] = await Promise.all([
      page.waitForRequest((r) => r.url().includes('/api/logs/requests') && r.method() === 'GET'),
      page.getByRole('button', { name: '查询', exact: true }).click(),
    ]);
    const url = new URL(req.url());
    expect(url.searchParams.get('status')).toBe('error');

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});

for (const width of [390, 1440]) {
  test(`日志筛选在 ${width}px 可收起并保留条件`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/logs');
    const toggle = page.getByRole('button', { name: '筛选', exact: true });
    const panel = page.locator('.lg-filters');
    const status = panel.locator('.lg-seg[aria-label="状态筛选"]');
    await openAdvancedFilters(page);
    expect(await toggle.getAttribute('aria-controls')).toBe(await panel.getAttribute('id'));

    const client = panel.getByRole('textbox', { name: '客户端' });
    await client.fill('test-client');
    const quickFilter = page.waitForRequest((r) => r.url().includes('/api/logs/requests') &&
      new URL(r.url()).searchParams.get('status') === 'error');
    await status.getByRole('button', { name: '失败', exact: true }).click();
    expect(new URL((await quickFilter).url()).searchParams.has('client')).toBe(false);
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(panel).toBeHidden();
    await expect(page.getByRole('textbox', { name: '关键词' })).toBeVisible();

    const [request] = await Promise.all([
      page.waitForRequest((r) => r.url().includes('/api/logs/requests') &&
        new URL(r.url()).searchParams.get('status') === 'error'),
      page.getByRole('button', { name: '查询', exact: true }).click(),
    ]);
    expect(new URL(request.url()).searchParams.get('status')).toBe('error');
    expect(new URL(request.url()).searchParams.get('client')).toBe('test-client');
    await toggle.focus();
    await toggle.press('Enter');
    await expect(panel).toBeVisible();
    await expect(client).toHaveValue('test-client');
    await expect(status.locator('.active')).toHaveText('失败');
  });
}

test('管理员共享链接只包含已应用的安全筛选，清除筛选不会删除日志', async ({ page }) => {
  await loginAsAdmin(page, { sessions: [] });
  await page.goto('/logs?status=error&user=private%40example.com&key=secret');
  await expect(page).toHaveURL(/\/logs\?status=error$/);
  const user = page.getByRole('textbox', { name: '用户', exact: true });
  const keyword = page.getByRole('textbox', { name: '关键词', exact: true });
  await expect(user).toHaveValue('');
  await user.fill('person@example.com');
  await keyword.fill('private term');
  await openAdvancedFilters(page);
  const time = page.getByLabel('开始时间', { exact: true });
  await time.fill('2026-12-12T11:15');
  await expect(page).toHaveURL(/\/logs\?status=error$/); // unsaved draft never enters the URL
  await page.getByRole('button', { name: '查询', exact: true }).click();
  await expect(page).toHaveURL(/range=custom/);
  const applied = new URL(page.url()).searchParams;
  expect([...applied.keys()].sort()).toEqual(['range', 'start', 'status']);

  const deletes: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'DELETE') deletes.push(r.url());
  });
  const reset = page.getByRole('button', { name: '清除筛选', exact: true });
  await page.getByRole('button', { name: '更多操作', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: '清空全部', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await reset.click();
  await expect(page).toHaveURL(/\/logs$/);
  await expect(user).toHaveValue('');
  await expect(keyword).toHaveValue('');
  await expect(time).toHaveValue('');
  await expect(reset).toBeDisabled();
  expect(deletes).toEqual([]);
});

test('普通用户打开分享链接仍只看到请求记录和安全重置', async ({ page }) => {
  await loginAsUser(page);
  await page.goto('/logs?tab=audits&status=error&range=7');
  await expect(page.getByRole('heading', { name: '请求日志', level: 1, exact: true })).toBeVisible();
  await expect(page.locator('.lg-applied-filters')).toContainText('失败');
  await expect(page.locator('.lg-filter-tools .filter-disclosure-count')).toHaveText('2');
  await expect(page.getByRole('button', { name: '清除筛选', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: '清空全部', exact: true })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '用户', exact: true })).toHaveCount(0);
});

test('请求日志下载沿用已应用的客户端筛选与 Key 尾号', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/logs');

  await openAdvancedFilters(page);
  const client = page.getByRole('textbox', { name: '客户端', exact: true });
  const key = page.getByRole('textbox', { name: '命中 Key 尾号', exact: true });
  const queryButton = page.getByRole('button', { name: '查询', exact: true });
  await client.fill(' cursor ');
  await queryButton.click();

  const exportRequest = (format: 'csv' | 'json') => (request: import('@playwright/test').Request) => {
    const url = new URL(request.url());
    return request.method() === 'GET' && url.pathname === '/api/logs/requests/export' &&
      url.searchParams.get('format') === format;
  };
  const [csv, csvRequest] = await Promise.all([
    page.waitForEvent('download'),
    page.waitForRequest(exportRequest('csv')),
    page.getByRole('button', { name: '导出 CSV', exact: true }).click(),
  ]);
  expect(csv.suggestedFilename()).toBe('request_logs.csv');
  expect(Object.fromEntries(new URL(csvRequest.url()).searchParams)).toEqual({ format: 'csv', client: 'cursor' });
  expect(await readFile(await csv.path(), 'utf8')).toContain('log-1');

  await key.fill(' CHAT ');
  const filtered = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return request.method() === 'GET' && url.pathname === '/api/logs/requests' &&
      url.searchParams.get('key_suffix') === 'CHAT' && url.searchParams.get('client') === 'cursor';
  });
  await queryButton.click();
  await filtered;
  await client.fill('unapplied-draft');
  const listCalls: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/logs/requests') listCalls.push(request.url());
  });
  const [json, request] = await Promise.all([
    page.waitForEvent('download'),
    page.waitForRequest(exportRequest('json')),
    page.getByRole('button', { name: '导出 JSON', exact: true }).click(),
  ]);
  expect(Object.fromEntries(new URL(request.url()).searchParams)).toEqual({
    format: 'json', client: 'cursor', key_suffix: 'CHAT',
  });
  const rows = JSON.parse(await readFile(await json.path(), 'utf8'));
  expect(rows.map((row: { id: string }) => row.id)).toEqual(['log-1']);
  expect(listCalls).toEqual([]);
});
