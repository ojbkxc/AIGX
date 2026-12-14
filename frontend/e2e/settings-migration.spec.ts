import { test, expect, loginAsAdmin } from './fixtures';

/**
 * 顶级页迁移冒烟（v1.0.93 设置菜单迁移 → 本轮「5 菜单融入系统设置」反转）。
 *
 * 迁移口径（docs/ROUTING-MENU-PARITY.md §9 的反转终态）：
 * - 通知：由顶级页 /notify 收敛回系统设置——/notify 旧路由 Navigate 到
 *   /settings?tab=notifications，侧栏不再有独立「通知」项，设置「通知」
 *   分类实挂 Notify 面板。
 *
 * 本文件只做「入口接线」级断言：旧路由重定向、侧栏项增减、面板挂载点。
 * 面板内部功能交互由 Notify 面板自身既有覆盖路径负责，此处不重复断言表单细节。
 */

test.describe('设置迁移 · 通知融入系统设置', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page, { sessions: [] });
  });

  test('通知已融入系统设置：/notify 旧路由重定向到设置通知 Tab，侧栏无独立「通知」项', async ({ page, pageErrors }) => {
    await page.goto('/');
    await expect(page.locator('.main-content')).toBeVisible();

    // 侧栏不再有独立「通知」菜单项（通知收进系统设置；adminOnly）。
    // 该项已从侧栏菜单移除，桌面/移动端都不渲染（mobile 侧栏收在抽屉里，
    // 不可见即未渲染），故直接断言计数为 0。
    await expect(page.getByRole('link', { name: '通知', exact: true })).toHaveCount(0);

    // 旧顶级路由 /notify：Navigate 到设置页通知 Tab，渲染通知配置骨架（总开关 + Telegram 卡）
    await page.goto('/notify');
    await expect(page).toHaveURL(/\/settings\?tab=notifications/);
    await expect(page.locator('.settings-layout')).toBeVisible();
    await expect(page.locator('.notify-shell')).toBeVisible();
    await expect(page.locator('.notify-shell h2', { hasText: '通知配置' })).toBeVisible();
    await expect(page.locator('.notify-shell')).toContainText('启用通知');
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('通用的通知分组可展开，旧通知书签仍打开同一个面板', async ({ page, pageErrors }) => {
    await page.goto('/settings?tab=notify');
    await expect(page.locator('.settings-nav-item.active')).toHaveText('通用');
    await expect(page.locator('.notify-shell')).toBeHidden();
    await page.locator('.settings-pane summary').getByText('通知', { exact: true }).click();
    await expect(page.locator('.notify-shell')).toBeVisible();
    await expect(page.locator('.notify-shell')).toContainText('启用通知');
    await page.goto('/settings?tab=notifications');
    await expect(page.locator('.settings-nav-item.active')).toHaveText('通用');
    await expect(page.locator('.notify-shell')).toBeVisible();
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});
