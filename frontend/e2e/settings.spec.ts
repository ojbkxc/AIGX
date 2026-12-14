import { test, expect, loginAsAdmin } from './fixtures';
import type { Page } from "@playwright/test";

/**
 * 系统设置 —— 分类导航回归（A2A v3.5.1 十二分类对齐 + 顶级页收敛终态）。
 *
 * 口径（对齐 Agent2API v3.5.1 settings-model 的 CATEGORIES，顺序逐项一致）：
 *   账户 / 通知 / 通用 / 显示 / 网关 / 提供商 / 超时 / 安全 / 数据 /
 *   反馈与需求 / 版本信息 / 更新
 * - 账户、提供商在 AIGX 是**入口占位**（真实面在 /profile 个人中心、/channels 渠道），
 *   但导航分类本身合法存在（A2A 同款分类表）。
 * - 通知本轮在设置页实挂 Notify 面板；网络代理 / 限流 / 易支付 由顶级页收敛回
 *   设置页 Tab（/proxy-pool / /limit / /epay 旧路由 Navigate 兼容旧书签）。
 * - 仍已迁出：AI 助手→/agent 抽屉、聊天→/chat、报表→仪表盘 Tab、
 *   计费→/products 计费设置 Tab。
 * - 已删除：流兼容 / 自动续写（A2A 无对应）。
 */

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

test.describe('系统设置分类（A2A v3.5.1 十二分类 + 收敛三分类 + 正则预设 = 17）', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/settings');
    await expect(page.locator('.settings-layout')).toBeVisible();
  });

  test('左栏渲染终态分类，默认落在通用', async ({ page, pageErrors }) => {
    await expect(nav(page)).toBeVisible();
    // 17 个分类全在，且导航项总数恰为 17（多一个少一个都要红）
    // 原 13 项（A2A 十二分类 + OAuth 登录）之外，本轮把顶级页网络代理 / 限流 /
    // 易支付 收敛回设置页，位置与 Settings 左栏（SETTINGS_CATEGORIES）逐项一致。
    for (const label of [
      '账户', '通知', '通用', '显示', '网关', '网络代理', '提供商', '超时',
      '限流', '安全', 'OAuth 登录', '易支付', '数据', '正则预设', '反馈与需求', '版本信息', '更新',
    ]) {
      await expect(nav(page).locator('.settings-nav-item', { hasText: label })).toHaveCount(1);
    }
    await expect(nav(page).locator('.settings-nav-item')).toHaveCount(17);
    // 仍然迁走的分类不出现在设置左栏
    for (const gone of ['AI 助手', '聊天', '报表', '重试', '限流与缓存', '计费', '系统信息']) {
      await expect(nav(page).locator('.settings-nav-item', { hasText: gone })).toHaveCount(0);
    }
    // 默认分类高亮，右栏是通用（使用限额）
    await expect(page.locator('.settings-nav-item.active')).toContainText('通用');
    await expect(page.locator('.settings-pane')).toContainText('使用限额');
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('重试在路由页「错误处理」、超时两处同源：设置「超时」分类 + 路由 rail 各一套字段', async ({ page, pageErrors }) => {
    // 设置右栏（默认通用态）不含任何超时/重试字段——超时是**独立分类**（A2A TimeoutPane），
    // 不再埋在通用里（本轮之前「超时」被并进路由页，现已回到设置分类）
    await expect(page.locator('.settings-pane')).not.toContainText('请求总超时');

    // 设置 → 超时：A2A TIMEOUT_FIELDS 四项（取值范围按 AIGX 后端区间）
    await nav(page).getByRole('button', { name: '超时', exact: true }).click();
    await expect(page).toHaveURL(/\?tab=timeout$/);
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

  test('反馈与需求分类：issue 入口 + 站内工单跳转（真落地，非空壳）', async ({ page, pageErrors }) => {
    await nav(page).locator('.settings-nav-item', { hasText: '反馈与需求' }).click();
    const pane = page.locator('.settings-pane');
    await expect(pane).toContainText('问题反馈');
    await expect(pane).toContainText('功能建议');
    await expect(pane).toContainText('提交工单（站内通道）');
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});
