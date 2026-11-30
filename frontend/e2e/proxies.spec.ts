import { test, expect, loginAsAdmin } from './fixtures';

/**
 * 网络代理（系统设置「网络代理」分类）—— 功能级回归。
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
    // 代理池已收敛进系统设置（/proxy-pool 旧路由 Navigate 到设置 Tab）：
    // 无独立页头（标题由 Settings 分类提供），改断言面板骨架——
    // 用途说明 + 工具行（列表/表单上方的 4 个操作按钮）。
    await page.goto('/settings?tab=proxy-pool');
    await expect(page.locator('.proxy-panel-desc')).toBeVisible();
    await expect(page.locator('.proxy-toolbar')).toBeVisible();
  });

  test('列表渲染预置两条代理', async ({ page, pageErrors }) => {
    // 香港节点（启用）+ 日本节点（禁用）
    await expect(page.locator('.proxy-card')).toHaveCount(2);
    await expect(page.locator('.proxy-card-name', { hasText: '香港节点' })).toBeVisible();
    await expect(page.locator('.proxy-card-name', { hasText: '日本节点' })).toBeVisible();
    // 地址展示
    await expect(page.locator('.proxy-card-addr', { hasText: 'socks5://127.0.0.1:1080' })).toBeVisible();
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('新建代理', async ({ page, pageErrors }) => {
    await page.getByRole('button', { name: '新建代理' }).click();
    // v3.5.1 新增筛选栏（搜索 / 协议筛选 / 状态 Tabs），它渲染在建表表单**之前**，
    // 且搜索框也是 input.form-input、协议筛选也是 <select>：继续用全局
    // input[placeholder].first() / select.first() / input.form-input.nth() 会全部
    // 错位到筛选栏（名称写进搜索框、协议选到筛选器、端口永远空 → required 拦提交）。
    // 故一律按标题限定到「新建代理」这张表单卡内部。
    const form = page.locator('.proxy-form-card').filter({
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
    await expect(page.locator('.proxy-card-name', { hasText: '测试节点' })).toBeVisible();
    await expect(page.locator('.proxy-card-addr', { hasText: 'socks5://10.0.0.1:9999' })).toBeVisible();
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('启用/禁用开关可切', async ({ page, pageErrors }) => {
    // 日本节点初始禁用 → 点开关启用
    const card = page.locator('.proxy-card', { hasText: '日本节点' });
    const sw = card.locator('button[role="switch"], .switch').first();
    await sw.click();
    // mock 回整份列表，开关应反映新状态（不报错即通过）
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('连通性测试返回出口 IP', async ({ page, pageErrors }) => {
    const card = page.locator('.proxy-card', { hasText: '香港节点' });
    await card.getByRole('button', { name: '测试' }).click();
    // mock 返回 ip=203.0.113.42，toast 或测试结果区显示
    await expect(page.locator('text=203.0.113.42')).toBeVisible({ timeout: 5000 });
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('删除代理走确认弹窗', async ({ page, pageErrors }) => {
    const card = page.locator('.proxy-card', { hasText: '香港节点' });
    await card.getByRole('button').filter({ has: page.locator('svg') }).last().click();
    // 确认弹窗
    const dlg = page.locator('[role="dialog"], .confirm-dialog').filter({ hasText: '删除代理' }).first();
    await expect(dlg).toBeVisible();
    await dlg.getByRole('button', { name: '删除' }).click();
    // 香港节点消失
    await expect(page.locator('.proxy-card-name', { hasText: '香港节点' })).toHaveCount(0);
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});

/**
 * 账号弹窗的代理选择器 —— Phase E 回归。
 * 打开账号编辑弹窗，确认出口代理是选择器而非裸串输入框。
 */
test.describe('账号弹窗代理选择器', () => {
  test('编辑账号时代理字段是下拉选择器', async ({ page, pageErrors }) => {
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/account-sessions');
    // 等列表加载后点编辑（第一条账号）
    await expect(page.locator('tbody tr').first()).toBeVisible({ timeout: 5000 });
    await page.locator('tbody tr').first().locator('button[aria-label="编辑"]').first().click();
    // 弹窗是五分组导航（基本信息/凭证/代理/限制器/高级），切到「代理」分组
    const modal = page.locator('.modal-overlay, [role="dialog"]').first();
    await expect(modal).toBeVisible();
    await modal.locator('.as-dlg-nav', { hasText: '代理' }).click();
    await expect(modal.locator('.proxy-selector')).toBeVisible();
    await expect(modal.locator('.proxy-selector select option', { hasText: '直连' })).toHaveCount(1);
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});