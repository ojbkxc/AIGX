import { test, expect, loginAsAdmin } from './fixtures';
import type { Page } from "@playwright/test";

/** 设置左栏分类导航 */
const nav = (page: import('@playwright/test').Page) => page.locator('.settings-nav');

async function openRoutingErrors(page: Page): Promise<void> {
  const rail = page.getByRole('navigation', { name: '路由分区' });
  await expect(rail).toBeVisible();
  const expand = rail.getByRole('button', { name: '展开路由菜单' });
  if (await expand.isVisible()) await expand.click();
  const advanced = rail.locator('details.rt-rail-advanced');
  await expect(advanced.locator('summary')).toBeVisible();
  if ((await advanced.getAttribute('open')) === null) await advanced.getByText('高级规则', { exact: true }).click();
  await advanced.getByRole('button', { name: '错误处理', exact: true }).click();
}

test.describe('系统设置 · 常用入口和高级分组', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/settings');
    await expect(page.locator('.settings-layout')).toBeVisible();
  });

  test('左栏渲染终态分类，默认落在通用', async ({ page, pageErrors }) => {
    await expect(nav(page)).toBeVisible();
    await expect(nav(page).getByRole('button')).toHaveText([
      '通用', '显示', '网关', '安全', '易支付', '数据', '关于与更新',
    ]);
    for (const gone of ['账户', '通知', '提供商', '超时', '限流', 'OAuth 登录', '正则预设', '版本信息', '更新']) {
      await expect(nav(page).getByRole('button', { name: gone, exact: true })).toHaveCount(0);
    }
    await expect(page.locator('#settings-sec-legal')).toBeVisible();
    await expect(page.locator('#settings-sec-checkin')).toBeVisible();
    await expect(page.locator('#settings-sec-overview')).toBeHidden();
    // 默认分类高亮，右栏是通用（使用限额）
    await expect(page.locator('.settings-nav-item.active')).toContainText('通用');
    await expect(page.locator('.settings-pane')).toContainText('使用限额');
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('配置总览直接打开网络代理，不重复显示搜索框', async ({ page }) => {
    await page.getByText('配置总览', { exact: true }).click();
    const overview = page.locator('#settings-sec-overview');
    await expect(overview).toBeVisible();
    await expect(overview.getByRole('searchbox')).toHaveCount(0);
    await expect(page.getByRole('searchbox', { name: '搜索设置项' })).toBeVisible();
    await overview.getByRole('link', { name: /网络代理/ }).click();
    await expect(page).toHaveURL(/\/routing\?tab=proxy$/);
    await expect(page.getByRole('heading', { name: '网络代理' })).toBeVisible();
  });

  test('超时留在网关高级分组，并兼容旧链接；重试仍在路由错误处理', async ({ page, pageErrors }) => {
    await expect(page.locator('.settings-pane')).not.toContainText('请求总超时');
    await nav(page).getByRole('button', { name: '网关', exact: true }).click();
    await expect(page.locator('#settings-sec-timeout')).toBeHidden();
    await page.getByText('请求与流量', { exact: true }).click();
    await expect(page.locator('#settings-sec-timeout')).toBeVisible();
    await page.goto('/settings?tab=timeout');
    await expect(nav(page).locator('[aria-current="page"]')).toHaveText('网关');
    const timeoutPane = page.locator('.settings-pane');
    await expect(timeoutPane.getByRole('heading', { name: '请求超时', exact: true })).toBeVisible();
    for (const field of ['连接中超时', '等待响应超时', '流式响应空闲超时', '非流式响应超时']) {
      await expect(timeoutPane.getByLabel(field)).toHaveCount(1);
    }

    // 路由页 rail 点「错误处理」→ RoutingErrorsPanel 渲染重试 4 字段 + 超时 5 字段
    await page.goto('/routing');
    await openRoutingErrors(page);
    const pane = page.locator('.rt-shell-main');
    await expect(pane).toContainText('最大重试次数（供应商切换）');
    await expect(pane).toContainText('同账号重试次数');
    await expect(pane).toContainText('重试间隔');
    await expect(pane).toContainText('直接换号/换供应商状态码');
    await expect(pane).toContainText('请求总超时 (秒)');
    await expect(pane).toContainText('连接超时 (秒)');
    await expect(pane).toContainText('流空闲超时 (秒)');
    await expect(pane).toContainText('非流式响应体超时 (秒)');
    await expect(pane.getByRole('tab', { name: '处理规则', exact: true })).toHaveAttribute('aria-selected', 'true');
    await pane.getByRole('tab', { name: '提供商处理规则（0）', exact: true }).click();
    await expect(pane.getByText('暂无提供商处理规则，全部跟随全局规则')).toBeVisible();
    await expect(pane.getByText('处理预览', { exact: true })).toBeVisible();
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('错误处理面板保存打到 /api/limits', async ({ page, pageErrors }) => {
    const calls: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/api/limits')) calls.push(r.method());
    });

    await page.goto('/routing');
    await openRoutingErrors(page);
    const retries = page.getByRole('spinbutton', { name: '最大重试次数（供应商切换）' });
    await expect(retries).toHaveValue('2');
    const save = page.locator('.rt-shell-main').getByRole('button', { name: '保存更改', exact: true });
    await expect(save).toBeDisabled();
    await retries.fill('3');
    const saved = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/limits' && request.method() === 'PUT');
    await save.click();
    expect((await saved).postDataJSON()).toEqual({ max_retries: 3 });
    await expect(save).toBeDisabled();
    await expect.poll(() => calls.filter((m) => m === 'PUT' || m === 'POST').length).toBe(1);
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('网关 / 数据 / 安全分类各自渲染内容', async ({ page, pageErrors }) => {
    await nav(page).locator('.settings-nav-item', { hasText: '网关' }).click();
    await expect(page.locator('.settings-pane')).toContainText('网络层');

    // 「数据」在导航里唯一，用 exact 精确匹配导航项自身的文本（避免命中分组名）
    await nav(page).getByRole('button', { name: '数据', exact: true }).click();
    await expect(page.locator('.settings-pane')).toContainText('数据管理');
    const text = await page.locator('.settings-pane').innerText();
    expect(text.length).toBeGreaterThan(10);

    await nav(page).locator('.settings-nav-item', { hasText: '安全' }).click();
    await expect(page.locator('.settings-pane')).toContainText('安全策略');
    await expect(page.locator('.settings-pane')).toContainText('IP 过滤');
    // 安全面板首屏会拉系统指标，e2e 桩未提供该数据时的 console 报错与本迁移无关，过滤后断言
    const relevant = pageErrors.filter((e) => !e.includes('Failed to fetch metrics'));
    expect(relevant, relevant.join('\n')).toEqual([]);
  });

  test('显示分类：主题 / 缩放 / 语言（真落地，非空壳）', async ({ page, pageErrors }) => {
    await nav(page).locator('.settings-nav-item', { hasText: '显示' }).click();
    const pane = page.locator('.settings-pane');
    await expect(pane).toContainText('主题');
    await expect(pane).toContainText('界面缩放');
    await expect(pane).toContainText('语言');
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('关于与更新包含版本、更新和可展开的反馈', async ({ page, pageErrors }) => {
    await nav(page).getByRole('button', { name: '关于与更新', exact: true }).click();
    await expect(page.locator('#settings-sec-system')).toBeVisible();
    await expect(page.locator('#settings-sec-update')).toBeVisible();
    await expect(page.locator('#settings-sec-feedback')).toBeHidden();
    await page.getByText('反馈与需求', { exact: true }).click();
    const pane = page.locator('.settings-pane');
    await expect(pane).toContainText('问题反馈');
    await expect(pane).toContainText('功能建议');
    await expect(pane).toContainText('提交工单（站内通道）');
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('查找把旧占位页直接跳到对应菜单，且能打开折叠项', async ({ page }) => {
    const search = page.getByRole('searchbox', { name: '搜索设置项' });
    await search.fill('内容护栏');
    await page.getByRole('button', { name: /内容护栏/ }).click();
    await expect(page).toHaveURL(/tab=gateway.*section=settings-sec-guardrail/);
    await expect(page.locator('#settings-sec-guardrail')).toBeVisible();
    await expect(page.locator('#settings-sec-guardrail')).toBeFocused();

    await search.fill('Cline');
    await expect(page.getByText('无匹配设置项')).toBeVisible();
    await search.fill('ZCode');
    await expect(page.getByText('无匹配设置项')).toBeVisible();
    await search.fill('提供商');
    await page.getByRole('button', { name: /提供商.*网关/ }).click();
    await expect(page).toHaveURL(/\/channels$/);

    await page.goto('/settings');
    await search.fill('个人中心');
    await page.getByRole('button', { name: /个人中心/ }).click();
    await expect(page).toHaveURL(/\/profile$/);
  });
});
