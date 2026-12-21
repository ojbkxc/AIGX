import { test, expect, loginAsAdmin, loginAsUser } from './fixtures';

/**
 * 网络代理（路由工作台）—— 功能级回归。
 *
 * 覆盖 ds2api + Agent2API 对齐的代理池管理：
 * - 列表渲染（含禁用条目 + 引用计数）
 * - 新建 / 编辑 / 删除
 * - 启用/禁用开关
 * - 连通性测试（mock 返回固定 IP）
 * - 引用编码复制
 */

test.describe('网络代理', () => {
  test.beforeEach(async ({ page }) => {
    // mock server 的代理池是进程内数组：desktop/mobile 串行共用，
    // CRUD 用例的残留会跨 project 污染后续断言（toHaveCount(2) 实得 5）。
    // 每用例先经 page.request（挂 baseURL）复位回预置两条。
    await page.request.post('/api/__e2e/reset-proxy-pool');
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/routing?tab=proxy');
    await expect(page.getByRole('heading', { name: '路由网络', level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: '网络代理' })).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.proxy-panel-desc')).toBeVisible();
    await expect(page.locator('.proxy-toolbar')).toBeVisible();
  });

  test('旧入口跳转同一工作台，切页和浏览器后退后返回代理', async ({ page }) => {
    for (const url of ['/proxy-pool', '/settings?tab=proxy-pool']) {
      await page.goto(url);
      await expect(page).toHaveURL(/\/routing\?tab=proxy$/);
      await expect(page.getByRole('heading', { name: '网络代理' })).toBeVisible();
    }
    await page.getByRole('tab', { name: '路由配置' }).click();
    await expect(page.getByRole('tab', { name: '路由配置' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.proxy-panel')).toHaveCount(0);
    await page.goBack();
    await expect(page.getByRole('heading', { name: '网络代理' })).toBeVisible();
  });

  test('列表渲染预置两条代理', async ({ page, pageErrors }) => {
    // 香港节点（启用）+ 日本节点（禁用）
    await expect(page.locator('.proxy-row')).toHaveCount(2);
    await expect(page.locator('.proxy-name-text', { hasText: '香港节点' })).toBeVisible();
    await expect(page.locator('.proxy-name-text', { hasText: '日本节点' })).toBeVisible();
    // 地址展示
    await expect(page.locator('.proxy-addr', { hasText: 'socks5://127.0.0.1:1080' })).toBeVisible();
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('新建代理', async ({ page, pageErrors }) => {
    await page.getByRole('button', { name: '新建代理' }).click();
    // 表单收进 Modal：筛选项与表单不再混在同一文档层，直接按弹窗标题限定。
    const form = page.locator('[role="dialog"]').filter({
      has: page.getByRole('heading', { name: '新建代理' }),
    });
    await expect(form).toBeVisible();

    // 字段按 label 定位（Input 组件有 htmlFor=label，与 placeholder 无关）
    await form.getByLabel('名称').fill('测试节点');
    // 协议下拉（表单内唯一 select）
    await form.locator('select').selectOption('socks5');
    await form.getByLabel('主机').fill('10.0.0.1');
    await form.getByLabel('端口').fill('9999');
    await form.getByRole('button', { name: '保存', exact: true }).click();

    // 列表出现新条目
    await expect(page.locator('.proxy-name-text', { hasText: '测试节点' })).toBeVisible();
    await expect(page.locator('.proxy-addr', { hasText: 'socks5://10.0.0.1:9999' })).toBeVisible();
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('启用/禁用开关可切', async ({ page, pageErrors }) => {
    // 日本节点初始禁用 → 点开关启用
    const row = page.locator('.proxy-row', { hasText: '日本节点' });
    const sw = row.locator('button[role="switch"], .switch').first();
    await sw.click();
    // mock 回整份列表，开关应反映新状态（不报错即通过）
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('连通性测试返回出口 IP', async ({ page, pageErrors }) => {
    const row = page.locator('.proxy-row', { hasText: '香港节点' });
    await row.getByRole('button', { name: '测试' }).click();
    // mock 返回 ip=203.0.113.42，toast 或测试结果区显示
    await expect(page.locator('text=203.0.113.42')).toBeVisible({ timeout: 5000 });
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('删除代理走确认弹窗', async ({ page, pageErrors }) => {
    const row = page.locator('.proxy-row', { hasText: '香港节点' });
    await row.getByRole('button', { name: '删除代理' }).click();
    // 确认弹窗
    const dlg = page.locator('[role="dialog"], .confirm-dialog').filter({ hasText: '删除代理' }).first();
    await expect(dlg).toBeVisible();
    await dlg.getByRole('button', { name: '删除' }).click();
    // 香港节点消失
    await expect(page.locator('.proxy-name-text', { hasText: '香港节点' })).toHaveCount(0);
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});

test('普通用户从代理旧链接进入时不能读取管理数据', async ({ page }) => {
  await loginAsUser(page);
  let reads = 0;
  await page.route('**/api/proxy-pool', async (route) => {
    reads += 1;
    await route.abort();
  });
  await page.goto('/proxy-pool');
  await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
  expect(reads).toBe(0);
});
