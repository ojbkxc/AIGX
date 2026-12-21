import { test, expect, loginAsAdmin, loginAsUser } from './fixtures';
import type { Page } from '@playwright/test';

/**
 * 信息架构整合（IA v2）—— 验收回归。
 *
 * 覆盖 docs/IA-CONSOLIDATION-SPEC.md §7.2 的落点：
 * - 侧栏整合：上游渠道与账号池合并为「供应商」；签到中心 / 系统设置「账户」
 *   顶级入口下线；「自动维护」并入系统设置。
 * - 旧路由重定向：/account-sessions、/checkin、/scheduled-tasks、
 *   /settings?tab=account、/model-manage?tab=meta。
 * - 供应商页：h1 + 2 Tab（供应商/健康，无「网关」）、旧 tab= 别名归一。
 * - 统一供应商列表：形态列（API Key / 账号池存量行）、账号池功能已下线。
 * - 用户管理单页列表；系统设置分类（无「定时任务」）；模型管理双 Tab +
 *   「覆盖管理」弹窗入口。
 *
 * 选择器一律走语义（role / title / 稳定文案），不依赖易变 class 名。
 */

// 供应渠道页 h1（Gateways 的 page-header，embedded 的 Channels 不再出 h1）
const gwTitle = (page: Page) => page.locator('.gw-header h1');
// 侧栏（桌面常驻 + 移动抽屉各一实例，取第一个即可读文案；两态 DOM 均在）
const sidebar = (page: Page) => page.locator('.sidebar-aside').first();

// 统一列表验收必须走当前服务端分页契约，不能以旧全量列表响应代替。
async function mockUnifiedChannelPage(page: Page): Promise<void> {
  const rows = [
    {
      id: 'ch-key-1', seq: 1, name: 'e2e-key-supplier', channel_type: 'openai_compatible',
      base_url: 'https://key.example.com/v1', api_key: '****', priority: 10, weight: 1,
      status: 'enabled', hidden: false, models: ['glm-4'], model_mapping: {}, response_time: 200, test_time: 0,
      balance_query_interval_secs: null, balance_last_query_at: null, balance_last_error: null,
    },
    {
      id: 'ch-pool-1', seq: 2, name: 'e2e-account-pool', channel_type: 'account',
      base_url: '', api_key: '', priority: 0, weight: 1,
      status: 'enabled', hidden: false, models: [], response_time: 0, test_time: 0,
      balance_query_interval_secs: null, balance_last_query_at: null, balance_last_error: null,
    },
  ];
  await page.route(/\/api\/channels(\?.*)?$/, (route) => {
    const request = route.request();
    if (request.method() !== 'GET') return route.fallback();
    const params = new URL(request.url()).searchParams;
    const pageNumber = Number(params.get('page'));
    const pageSize = Number(params.get('page_size'));
    if (params.get('view') !== 'page' || !Number.isSafeInteger(pageNumber) || pageNumber < 1 ||
        !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      return route.fulfill({ status: 400, json: { success: false, message: 'Expected bounded channel page' } });
    }
    const offset = (pageNumber - 1) * pageSize;
    return route.fulfill({
      json: {
        success: true,
        view: 'page',
        data: rows.slice(offset, offset + pageSize),
        page: pageNumber,
        page_size: pageSize,
        total: rows.length,
        all_total: rows.length,
      },
    });
  });
}

test.describe('IA 整合 · 侧栏与路由', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page, { sessions: [] });
  });

  test('侧栏已整合：A2A 四分组，五个业务入口收进插件页六子 tab，保留用户管理/设置/模型管理/插件', async ({ page, pageErrors }) => {
    await page.goto('/');
    await expect(page.locator('.main-content')).toBeVisible();

    const nav = sidebar(page);
    // 账号 / 签到中心 / 路由 / 定时任务 / 自动维护 / 兼容矩阵 / MCP & Skills
    // 已归入插件页六子 tab 或运维工作区子导航，外层侧栏不再列出。
    for (const gone of ['渠道与账号池', '账号池', '账号', '签到中心', '路由', '定时任务', '自动维护', '兼容矩阵', 'MCP & Skills']) {
      await expect(nav.getByRole('link', { name: gone, exact: true })).toHaveCount(0);
    }
    for (const kept of ['用户管理', '设置', '模型管理', '插件', '网关 Key']) {
      await expect(nav).toContainText(kept);
    }

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('旧路由重定向到归并后的落点', async ({ page, pageErrors }) => {
    // 账号池 / 签到已下线：旧入口落到供应商列表
    await page.goto('/account-sessions');
    await expect(page).toHaveURL(/\/channels(\?|$)/);

    // Legacy admin check-in now has its own workspace under Supply Channels.
    await page.goto('/checkin');
    await expect(page).toHaveURL(/\/channels\/checkins$/);
    await expect(page.getByRole('heading', { name: '签到中心', exact: true, level: 1 })).toBeVisible();

    // 定时任务已独立成页（A2A 侧栏「诊断 → 定时任务」），不再是设置内锚点
    await page.goto('/scheduled-tasks');
    await expect(page).toHaveURL(/\/scheduled-tasks$/);
    await expect(page.getByRole('heading', { name: '定时任务', exact: true, level: 1 })).toBeVisible();

    await page.goto('/settings?tab=account');
    await expect(page).toHaveURL(/\/profile$/);

    await page.goto('/model-manage?tab=meta');
    await expect(page).toHaveURL(/\/model-manage\?tab=catalog/);

    // 模型审核并入 /model-manage?tab=review：旧 /channels?tab=plugin-accounts 深链
    // 保留 account/model/fromProvider 参数并明确提示定位失败（不落到第一条）。
    await page.goto('/channels?tab=plugin-accounts&account=00000000-0000-4000-8000-000000000001&model=pub');
    await expect(page).toHaveURL(/\/model-manage\?tab=review/);
    await expect(page).toHaveURL(/account=00000000-0000-4000-8000-000000000001/);
    await expect(page).toHaveURL(/model=pub/);
    await expect(page.getByTestId('model-review-page')).toBeVisible();

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});

test.describe('IA 整合 · 供应商页', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page, { sessions: [] });
  });

  test('/channels h1 为供应渠道，恰好 2 个 Tab 且无「网关」/「模型审核」', async ({ page, pageErrors }) => {
    await page.goto('/channels');
    await expect(gwTitle(page)).toHaveText('供应渠道');

    await expect(page.getByRole('tab')).toHaveCount(2);
    for (const name of ['供应渠道', '健康与熔断']) {
      await expect(page.getByRole('tab', { name, exact: true })).toHaveCount(1);
    }
    // 模型审核已并入 /model-manage?tab=review，不再是供应渠道页的 Tab。
    await expect(page.getByRole('tab', { name: '模型审核', exact: true })).toHaveCount(0);
    await expect(page.getByRole('tab', { name: '账号', exact: true })).toHaveCount(0);
    await expect(page.getByRole('tab', { name: '网关' })).toHaveCount(0);
    await expect(page.getByRole('tab', { name: '账号池' })).toHaveCount(0);
    await expect(page.getByRole('tab', { name: '签到' })).toHaveCount(0);

    // 插件账号是插件工作台自己的菜单：?tab=provider-accounts 直接渲染账号页，
    // 不经过供应渠道页壳（无「供应渠道」页头/页签）。
    await page.route(/\/api\/plugins\/provider-accounts(\?.*)?$/, (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      return route.fulfill({ json: { success: true, data: [], total: 0, page: 1, size: 20 } });
    });
    await page.goto('/channels?tab=provider-accounts');
    await expect(gwTitle(page)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: '插件账号', exact: true })).toBeVisible();
    await expect(page.getByRole('tab', { name: '供应渠道', exact: true })).toHaveCount(0);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('旧 tab= 别名 upstream / gateway / accounts / checkin 归一为供应商 Tab', async ({ page, pageErrors }) => {
    for (const alias of ['upstream', 'gateway', 'accounts', 'checkin']) {
      await page.goto(`/channels?tab=${alias}`);
      // 供应商 Tab 选中 + 标题在
      await expect(page.getByRole('tab', { name: '供应渠道' })).toHaveAttribute('aria-selected', 'true');
      await expect(gwTitle(page)).toHaveText('供应渠道');
      // URL 归一：tab 参数被清掉（replace），不再残留别名
      await expect(page).toHaveURL(/\/channels(\?|$)/);
      await expect(page).not.toHaveURL(/tab=/);
    }
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('统一列表：形态列回显账号池存量行，账号池管理入口已下线', async ({ page, pageErrors }) => {
    await mockUnifiedChannelPage(page);

    await page.goto('/channels');

    // 两行都在（账号池型不再被前端过滤）
    const rows = page.locator('.channels-table tbody tr');
    await expect(rows).toHaveCount(2);
    const poolRow = rows.filter({ hasText: 'e2e-account-pool' });
    const keyRow = rows.filter({ hasText: 'e2e-key-supplier' });
    await expect(poolRow).toHaveCount(1);
    await expect(keyRow).toHaveCount(1);

    // 表头含「形态」；「账号数」列已随账号池下线删除
    const head = page.locator('.channels-table thead');
    await expect(head).toContainText('形态');
    await expect(head).not.toContainText('账号数');

    // 形态列文案
    await expect(poolRow.locator('.ch-kind-badge')).toContainText('账号池');
    await expect(keyRow.locator('.ch-kind-badge')).toContainText('API Key');

    // 账号池管理入口已下线：全表不再有「管理账号」
    await expect(page.getByTitle('管理账号')).toHaveCount(0);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('供应商页无横向溢出（含 2 Tab）', async ({ page }) => {
    await page.goto('/channels');
    await expect(page.getByRole('tab')).toHaveCount(2);
    const overflow = await page.evaluate(() => {
      const de = document.documentElement;
      return de.scrollWidth - de.clientWidth;
    });
    expect(overflow).toBeLessThanOrEqual(1);
  });

  test('证据截图：供应商统一列表（desktop + 390px）', async ({ page }, testInfo) => {
    await mockUnifiedChannelPage(page);
    await page.goto('/channels');
    await expect(page.locator('.channels-table tbody tr')).toHaveCount(2);
    await page.screenshot({ path: `.e2e-shots/ia-supplier-${testInfo.project.name}.png`, fullPage: true });
  });
});

test.describe('IA 整合 · 用户管理 / 系统设置 / 模型管理', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page, { sessions: [] });
  });

  test('用户管理为单页列表（工具权限 Tab 已下线）', async ({ page, pageErrors }) => {
    await page.goto('/users');
    await expect(page.getByRole('heading', { name: '用户管理' })).toBeVisible();
    await expect(page.getByRole('tab')).toHaveCount(0);

    // 旧 ?tab=tools 链接不再有专门 Tab，回落到同一用户列表页
    await page.goto('/users?tab=tools');
    await expect(page.getByRole('heading', { name: '用户管理' })).toBeVisible();
    await expect(page.getByRole('tab')).toHaveCount(0);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('自动维护是诊断菜单的独立页，设置内搜索仍能打开同一面板', async ({ page, pageErrors }) => {
    await page.goto('/settings?tab=about');
    const nav = page.locator('.settings-nav');
    await expect(nav.getByRole('button', { name: '关于与更新' })).toBeVisible();
    await expect(nav.getByRole('button', { name: '自动维护' })).toHaveCount(0);
    const panel = page.locator('#settings-sec-maintenance');
    await expect(panel).toBeHidden();

    const ongoing = page.waitForRequest((request) =>
      new URL(request.url()).pathname === '/api/maintenance' && request.method() === 'GET',
    );
    await page.getByRole('searchbox', { name: '搜索设置项' }).fill('定时任务');
    await page.getByRole('button', { name: /自动维护.*定时任务/ }).click();
    await ongoing;
    await expect(page).toHaveURL(/\/settings\?tab=about&section=settings-sec-maintenance$/);
    await expect(panel.getByRole('heading', { name: '自动维护', exact: true })).toBeVisible();

    // 独立页：A2A 侧栏「诊断 → 自动维护」
    await page.goto('/maintenance');
    await expect(page).toHaveURL(/\/maintenance$/);
    await expect(page.locator('.maintenance-page h2')).toHaveText('自动维护');

    // 旧 ?tab=scheduled 书签改道独立定时任务页
    await page.goto('/settings?tab=scheduled');
    await expect(page).toHaveURL(/\/scheduled-tasks$/);
    await expect(page.getByRole('heading', { name: '定时任务', exact: true, level: 1 })).toBeVisible();
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('模型管理仅显示目录；?tab=meta 回落目录；「覆盖管理」入口可开弹窗；分区可切到模型审核', async ({ page, pageErrors }) => {
    await page.goto('/model-manage');
    await expect(page.locator('.mm-layout')).toBeVisible();
    await expect(page.getByRole('tab', { name: '定价倍率' })).toHaveCount(0);
    await expect(page.getByRole('tab', { name: '元信息覆盖' })).toHaveCount(0);

    // 分区切换（普通 Link，不占用 role=tab）：模型目录 / 模型审核。
    await expect(page.getByRole('link', { name: '模型目录', exact: true }))
      .toHaveAttribute('href', '/model-manage?tab=catalog');
    await expect(page.getByRole('link', { name: '模型审核', exact: true }))
      .toHaveAttribute('href', '/model-manage?tab=review');

    // 旧 ?tab=meta 回落目录
    await page.goto('/model-manage?tab=meta');
    await expect(page).toHaveURL(/\/model-manage\?tab=catalog/);
    await expect(page.locator('.mm-layout')).toBeVisible();

    // 「覆盖管理」入口存在且能打开弹窗（弹窗已迁 ui/Modal，用对话框语义定位）
    await page.getByRole('button', { name: '覆盖管理' }).click();
    await expect(page.getByRole('dialog').filter({ hasText: '元信息覆盖' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog').filter({ hasText: '元信息覆盖' })).toHaveCount(0);

    // 切到模型审核：账号级审核视图（静态服务器给空投影 → 明确空态而非错误）。
    await page.getByRole('link', { name: '模型审核', exact: true }).click();
    await expect(page).toHaveURL(/\/model-manage\?tab=review/);
    await expect(page.getByTestId('model-review-pane')).toBeVisible();
    await expect(page.getByText('当前筛选下没有账号模型行。')).toBeVisible();
    // 旧版预登记/路由网络面板默认折叠，不抢首屏、也不提前拉注册表。
    expect(await page.locator('details.mr-legacy').evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});

test('普通用户不能通过旧书签或设置直链访问自动维护', async ({ page }) => {
  await loginAsUser(page);
  const maintenanceRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/maintenance')) maintenanceRequests.push(request.url());
  });
  for (const old of ['/maintenance', '/scheduled-tasks', '/settings?tab=scheduled', '/settings?tab=about&section=settings-sec-maintenance']) {
    await page.goto(old);
    await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
    await expect(page.locator('#settings-sec-maintenance')).toHaveCount(0);
  }
  expect(maintenanceRequests).toEqual([]);
});

test('普通用户不能直达独立上游签到页', async ({ page }) => {
  await loginAsUser(page);
  await page.goto('/channels/checkins');
  await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '上游签到', exact: true, level: 1 })).toHaveCount(0);
});
