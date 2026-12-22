import { test, expect, loginAsAdmin } from './fixtures';
import type { Locator, Page } from '@playwright/test';

/**
 * 侧栏布局：四分组菜单 + 逐项隐藏 / 恢复（服务端权威副本 + localStorage 首帧缓存）。
 *
 * 数据模型见 `src/lib/sidebar-layout.ts`：
 *   `{ hidden: [menuKey] }`
 * 权威副本在 `GET/PUT /api/sidebar-layout`，localStorage `aigx-sidebar-layout-v1`
 * 是首帧缓存。E2E 里 `/api/sidebar-layout` 落到静态服务器默认桩（无 `layout`
 * 字段）⇒ 前端沿用缓存，因此断言打缓存即可。
 *
 * 判据：
 *  1. 保留菜单分组及顺序，分组名只作为无障碍标签，不显示在展开侧栏或抽屉；
 *     普通用户看不到的空组不占位；
 *  2. 隐藏一项后该链接离开 DOM（不是 `display:none` 假隐藏），
 *     底部出现「已隐藏 N 项 · 恢复」这条回来的路；
 *  3. 固定项（系统设置）不可隐藏；
 *  4. 老存盘里的 `groups` 字段被静默忽略，`hidden` 里不认识的键被丢弃、不计数；
 *  5. 普通用户隐藏管理项后不该冒出「点不动」的计数。
 */

/** 当前可见侧栏（桌面常驻 / 窄屏先唤出抽屉） */
async function openSidebar(page: Page): Promise<void> {
  const isMobile = (page.viewportSize()?.width ?? 1440) <= 768;
  if (isMobile) {
    await page.locator('.mobile-menu-btn').click();
  }
  await expect(page.locator('.sidebar-aside').filter({ visible: true }).first()).toBeVisible();
}

async function expectPrimaryMenuOrder(side: Locator): Promise<void> {
  const links = side.getByRole('navigation').getByRole('link');
  for (const [index, path] of ['/', '/chat', '/dreamland'].entries()) {
    await expect(links.nth(index)).toHaveAttribute('href', path);
    await expect(links.nth(index)).toBeVisible();
    await expect(side.locator(`.nav-item[href="${path}"]`)).toHaveCount(1);
  }
}

const LAYOUT_KEY = 'aigx-sidebar-layout-v1';

function layoutStored(page: Page): Promise<{ hidden: string[] } | null> {
  return page.evaluate((k) => {
    const text = localStorage.getItem(k);
    return text ? (JSON.parse(text) as { hidden: string[] }) : null;
  }, LAYOUT_KEY);
}

test.describe('侧栏菜单隐藏', () => {
  test('分组渲染：保留菜单顺序且不显示分组名称', async ({ page, pageErrors }) => {
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/');
    await openSidebar(page);

    const desktopSide = page.locator('.sidebar-desktop .sidebar-aside');

    const side = page.locator('.sidebar-aside').filter({ visible: true }).first();
    await expectPrimaryMenuOrder(side);
    const names = ['概览', '分发与商业化', '转发链路', '系统'];
    const groups = desktopSide.locator('.sidebar-nav-group');
    await expect(groups).toHaveCount(names.length);
    for (const [index, name] of names.entries()) {
      await expect(groups.nth(index)).toHaveAttribute('aria-label', name);
      await expect(side.getByText(name, { exact: true })).toHaveCount(0);
    }

    // 菜单：关键的几项都在，且仍是 .nav-item 链接
    await expect(desktopSide.locator('.nav-item[href="/"]')).toHaveCount(1);
    await expect(desktopSide.locator('.nav-item[href="/pricing"]')).toHaveCount(1);
    await expect(desktopSide.locator('.nav-item[href="/chat"]')).toHaveCount(1);
    await expect(desktopSide.locator('.nav-item[href="/users"]')).toHaveCount(1);
    await expect(desktopSide.locator('.nav-item[href="/wallet"]')).toHaveCount(0);
    await expect(desktopSide.locator('.nav-item[href="/settings"]')).toHaveCount(1);
    // 供应渠道保留在外层侧栏
    await expect(desktopSide.locator('.nav-item[href="/channels"]')).toHaveCount(1);
    // 已归入插件页 / 运维工作区子导航的六个入口不再占外层侧栏
    for (const href of ['/channels/checkins', '/routing', '/scheduled-tasks', '/maintenance', '/tools', '/plugin-compatibility']) {
      await expect(desktopSide.locator(`.nav-item[href="${href}"]`)).toHaveCount(0);
    }

    // 页面刷新后仍保持四个分组。
    await page.reload();
    await expect(desktopSide.locator('.sidebar-nav-group')).toHaveCount(names.length);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('隐藏一项：链接离开 DOM、计数提示出现、恢复后原样回来', async ({ page, pageErrors }) => {
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/');
    await openSidebar(page);

    // 结构断言打在**桌面那一份**侧栏上（`.sidebar-desktop .sidebar-aside`）：
    // 它始终挂载，与抽屉共用同一份布局状态，窄屏下同样成立。
    const desktopSide = page.locator('.sidebar-desktop .sidebar-aside');
    const clickableSide = () => page.locator('.sidebar-aside').filter({ visible: true }).first();
    const isMobile = (page.viewportSize()?.width ?? 1440) <= 768;

    // 前置：正常显示
    await expect(desktopSide.locator('.nav-item[href="/chat"]')).toHaveCount(1);
    await expect(desktopSide.locator('.sidebar-restore-groups')).toHaveCount(0);

    // 隐藏「聊天」：等价于 `setItemHidden(layout, '/chat', true)` 的落盘结果，
    // 从存储注入（布局模型没有逐项隐藏的 UI 入口）。
    await page.evaluate((k) => {
      localStorage.setItem(k, JSON.stringify({ hidden: ['/chat'] }));
    }, LAYOUT_KEY);
    await page.reload();
    await openSidebar(page);

    // 离开 DOM：链接消失，底部出现恢复入口
    await expect(desktopSide.locator('.nav-item[href="/chat"]')).toHaveCount(0);
    await expect(desktopSide.locator('.sidebar-restore-groups')).toHaveText(/已隐藏 1 项 · 恢复/);
    expect((await layoutStored(page))?.hidden).toEqual(['/chat']);

    // 刷新后仍隐藏（读缓存，服务端桩无布局不覆盖）
    await page.reload();
    await expect(desktopSide.locator('.nav-item[href="/chat"]')).toHaveCount(0);
    await expect(desktopSide.locator('.sidebar-restore-groups')).toHaveText(/已隐藏 1 项/);

    // 恢复：链接回来、提示条消失、隐藏列表清空
    await openSidebar(page);
    await clickableSide().locator('.sidebar-restore-groups').click();
    await expect(desktopSide.locator('.nav-item[href="/chat"]')).toHaveCount(1);
    await expect(desktopSide.locator('.sidebar-restore-groups')).toHaveCount(0);
    expect((await layoutStored(page))?.hidden).toEqual([]);

    // 桌面档再补一条「真的能看见」：窄屏下桌面侧栏被 CSS 收起，可见性无意义
    if (!isMobile) {
      await expect(desktopSide.locator('.nav-item[href="/chat"]')).toBeVisible();
    }

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('固定项（系统设置）不可隐藏：显隐规整时被剔除，隐藏按钮也不存在', async ({ page, pageErrors }) => {
    await loginAsAdmin(page, { sessions: [] });
    // 就算存盘里被手工塞进固定项，normalizeHidden 也会把它剔掉。
    await page.addInitScript((k) => {
      localStorage.setItem(k, JSON.stringify({ hidden: ['/settings'] }));
    }, LAYOUT_KEY);
    await page.goto('/');
    await openSidebar(page);

    const side = page.locator('.sidebar-aside').filter({ visible: true }).first();
    await expect(side.locator('.nav-item[href="/settings"]')).toHaveCount(1);
    // 存盘里唯一的隐藏项被剔除 ⇒ 没有任何隐藏计数
    //（normalizeHidden 是读时规整、不回写 localStorage，故只断言渲染行为）
    await expect(side.locator('.sidebar-restore-groups')).toHaveCount(0);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('残留的未知菜单键被丢弃，老 groups 字段被忽略（菜单下线后旧存盘不该继续生效）', async ({ page, pageErrors }) => {
    // 存一份分组模型之前的老结构：groups + 含已下线键的 hidden。
    // normalizeHidden 只读 hidden、只收 SIDEBAR_MENUS 里还认得的 key。
    await page.addInitScript((k) => {
      localStorage.setItem(
        k,
        JSON.stringify({
          groups: [
            { id: 'g-general', label: '通用', custom: false, hidden: false, items: ['/', '/chat', '/ghost-menu'] },
          ],
          hidden: ['/ghost-menu'],
        }),
      );
    }, LAYOUT_KEY);
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/');
    await openSidebar(page);

    const side = page.locator('.sidebar-aside').filter({ visible: true }).first();
    // ghost 不进渲染、也不计入隐藏数。
    await expect(side.locator('.nav-item[href="/ghost-menu"]')).toHaveCount(0);
    await expect(side.locator('.sidebar-restore-groups')).toHaveCount(0);
    // 老 groups 字段完全不参与渲染：分组数量只由 SIDEBAR_GROUPS 决定（管理员 4 组）
    await expect(page.locator('.sidebar-desktop .sidebar-nav-group')).toHaveCount(4);
    //（normalizeHidden 读时规整、不回写 localStorage：ghost 只在渲染层被丢弃，
    //  存储里的原始值不动，故这里只断言渲染行为）

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('普通用户看不到管理项，隐藏计数也不该把它算进来', async ({ page, pageErrors }) => {
    // 普通用户视角：只注入角色=user 的登录态，并预先「隐藏」管理项
    await page.addInitScript((k) => {
      localStorage.setItem('token', 'e2e-token');
      localStorage.setItem('expires_at', String(Date.now() + 24 * 3600 * 1000));
      localStorage.setItem('email', 'user@aigx.local');
      localStorage.setItem('username', 'user');
      localStorage.setItem('role', 'user');
      localStorage.setItem('i18n_lang', 'zh');
      localStorage.setItem(k, JSON.stringify({ hidden: ['/model-manage'] }));
    }, LAYOUT_KEY);
    await page.goto('/');
    await openSidebar(page);

    const side = page.locator('.sidebar-aside').filter({ visible: true }).first();
    // 管理项本来就不可见，因此「已隐藏 N 项」不该冒出来（否则是个点不动的计数）
    await expect(side.locator('.sidebar-restore-groups')).toHaveCount(0);
    await expect(side.locator('.nav-item[href="/model-manage"]')).toHaveCount(0);
    // 普通用户能看到的项仍在
    await expectPrimaryMenuOrder(side);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});
test('an acknowledged reset replaces stale browser layout without uploading it', async ({ page }) => {
  await loginAsAdmin(page, { sessions: [] });
  await page.addInitScript((key) => {
    localStorage.setItem(key, JSON.stringify({ hidden: ['/chat'] }));
  }, LAYOUT_KEY);
  let puts = 0;
  await page.route('**/api/sidebar-layout', (route) => {
    if (route.request().method() === 'PUT') puts += 1;
    return route.fulfill({ json: { success: true, initialized: true, layout: null } });
  });
  await page.goto('/');
  await expect(page.locator('.sidebar-desktop .nav-item[href="/chat"]')).toHaveCount(1);
  expect((await layoutStored(page))?.hidden).toEqual([]);
  expect(puts).toBe(0);
});

test('an unreadable layout retains the local view and never writes back on focus', async ({ page }) => {
  await loginAsAdmin(page, { sessions: [] });
  await page.addInitScript((key) => {
    localStorage.setItem(key, JSON.stringify({ hidden: ['/chat'] }));
  }, LAYOUT_KEY);
  let puts = 0;
  let reads = 0;
  await page.route('**/api/sidebar-layout', (route) => {
    if (route.request().method() === 'PUT') puts += 1;
    if (route.request().method() === 'GET') reads += 1;
    return route.fulfill({ status: 503, json: { success: false } });
  });
  await page.goto('/');
  await expect.poll(() => reads).toBeGreaterThan(0);
  const previous = reads;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => reads).toBeGreaterThan(previous);
  await expect(page.locator('.sidebar-desktop .nav-item[href="/chat"]')).toHaveCount(0);
  expect((await layoutStored(page))?.hidden).toEqual(['/chat']);
  expect(puts).toBe(0);
});

test('menu labels and desktop rows stay compact without shrinking mobile touch targets', async ({ page, isMobile }) => {
  await loginAsAdmin(page);
  await page.goto('/');
  await openSidebar(page);
  const side = page.locator('.sidebar-aside').filter({ visible: true }).first();
  const viewportWidth = page.viewportSize()?.width ?? 1440;
  const expectedRailWidth = isMobile
    ? Math.min(viewportWidth * 0.76, 264)
    : Math.min(228, Math.max(196, viewportWidth * 0.15));
  const rail = isMobile ? page.locator('.mobile-drawer') : side;
  expect(Math.abs(((await rail.boundingBox())?.width ?? 0) - expectedRailWidth)).toBeLessThan(1);
  const dashboard = side.getByRole('link', { name: '报表', exact: true });
  await expect(dashboard).toHaveCSS('font-size', isMobile ? '13px' : '12px');
  const search = side.getByRole('button', { name: '搜索页面与配置项', exact: true });
  await expect(search).toHaveCSS('font-size', isMobile ? '13px' : '12px');
  if (isMobile) expect((await search.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  await expect(dashboard.locator('span')).toHaveCSS('white-space', 'nowrap');
  const dashboardHeight = (await dashboard.boundingBox())?.height ?? 0;
  if (isMobile) {
    expect(dashboardHeight).toBeGreaterThanOrEqual(44);
  } else {
    expect(dashboardHeight).toBeCloseTo(32, 0);
  }
  await dashboard.click({ trial: true });
  if (isMobile) {
    const more = side.getByRole('button', { name: '更多', exact: true });
    await expect(more).toBeVisible();
    expect((await more.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  }

  await page.goto('/settings');
  const about = page.getByRole('navigation', { name: '设置分区' }).getByRole('button', { name: '关于与更新' });
  await expect(about).toHaveCSS('font-size', '12px');
  expect((await about.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(isMobile ? 44 : 38);
  // The narrow settings strip may scroll horizontally; the page must not.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);

  await page.goto('/products');
  const planTab = page.getByRole('tab', { name: '套餐管理', exact: true });
  await expect(planTab).toHaveCSS('font-size', isMobile ? '13px' : '12px');
  if (isMobile) expect((await planTab.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);

});
