import { test, expect, loginAsAdmin } from './fixtures';
import type { Page } from '@playwright/test';

/** 窄屏（mobile project）默认折叠低频分组：交互/可见断言前先全部展开。 */
async function expandDashboardSections(page: Page): Promise<void> {
  await expect(page.locator('.dash-section').first()).toBeVisible();
  const collapsed = page.locator('.dash-section .dash-section-toggle[aria-expanded="false"]');
  for (let i = 0; i < 3; i++) {
    if ((await collapsed.count()) === 0) break;
    await collapsed.evaluateAll((buttons) => buttons.forEach((button) => (button as HTMLElement).click()));
    await page.waitForTimeout(50);
  }
  await expect(collapsed).toHaveCount(0);
}

test('缓存命中按请求数：0% 是有效读数，无请求小时断线', async ({ page }) => {
  await loginAsAdmin(page);
  await page.route(/\/api\/dashboard\/report\/cache_rates(?:\?|$)/, (route) => route.fulfill({
    json: { success: true, data: [
      { window: '10m', requests: 0, hit_requests: 0, rate: 0, sampled: true },
      { window: '1h', requests: 5, hit_requests: 0, rate: 0 },
      { window: '24h', requests: 5, hit_requests: 2, rate: 40, input_tokens: 100, hit_input_tokens: 99 },
      { window: '7d', rate: 20 },
    ] },
  }));
  await page.route('**/api/dashboard/report/cache_trend_24h', (route) => route.fulfill({
    json: { success: true, data: [
      { hour: '2026-12-14T01', requests: 5, rate: 0, total_tokens: 100 },
      { hour: '2026-12-14T02', requests: 0, rate: 0, total_tokens: 0 },
      { hour: '2026-12-14T03', requests: 5, rate: 40, total_tokens: 200 },
      { hour: '2026-12-14T04', requests: 4, rate: 50, total_tokens: 300 },
    ] },
  }));
  await page.goto('/');
  await expandDashboardSections(page);
  const rates = page.locator('.section-card').filter({ has: page.getByRole('heading', { name: '缓存命中率（请求数口径）' }) });
  const windowCard = (name: string) => rates.locator('.stat-card').filter({ has: page.getByText(name, { exact: true }) });
  await expect(rates).toContainText('命中请求数 ÷ 总请求数；不表示缓存命中的 Token 比例。');
  await expect(windowCard('10m')).toContainText('无请求样本 · 抽样');
  await expect(windowCard('10m').locator('.stat-value')).toHaveText('—');
  await expect(windowCard('1h').locator('.stat-value')).toHaveText('0.0%');
  await expect(windowCard('24h').locator('.stat-value')).toHaveText('40.0%');
  await expect(windowCard('7d').locator('.stat-value')).toHaveText('—');

  const trend = page.locator('.section-card').filter({ has: page.getByRole('heading', { name: '近 24 小时缓存命中' }) });
  await expect(trend).toContainText('左轴：请求命中率');
  await expect(trend).toContainText('右轴：总 Token');
  await expect(trend.locator('circle[data-series="request-hit-rate"]')).toHaveCount(3);
  const line = trend.locator('polyline[data-series="request-hit-rate"]');
  await expect(line).toHaveCount(1);
  await expect(line).toHaveAttribute('points', /^\S+ \S+$/);
});

test('补零的 24 小时不是持续 0% 命中', async ({ page }) => {
  await loginAsAdmin(page);
  await page.route('**/api/dashboard/report/cache_trend_24h', (route) => route.fulfill({
    json: { success: true, data: [{ hour: '2026-12-14T01', requests: 0, rate: 0, total_tokens: 0 }] },
  }));
  await page.goto('/');
  await expandDashboardSections(page);
  const trend = page.locator('.section-card').filter({ has: page.getByRole('heading', { name: '近 24 小时缓存命中' }) });
  await expect(trend).toContainText('近 24 小时无请求样本');
  await expect(trend.locator('svg')).toHaveCount(0);
});
