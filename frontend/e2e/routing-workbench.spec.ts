import { test, expect, loginAsAdmin } from './fixtures';

test.describe('路由工作台', () => {
  test('桌面左边选范围、右边先显示当前编辑器，次要工具默认折叠', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 950 });
    await loginAsAdmin(page);
    await page.goto('/routing');
    const rail = page.getByRole('navigation', { name: '路由分区' });
    const editor = page.getByRole('region', { name: '分层档案' });
    await expect(editor.getByRole('heading', { name: '全局默认', exact: true })).toBeVisible();
    const railBox = await rail.boundingBox();
    const editorBox = await editor.boundingBox();
    expect(railBox).not.toBeNull();
    expect(editorBox).not.toBeNull();
    expect(editorBox!.x).toBeGreaterThanOrEqual(railBox!.x + railBox!.width);
    await expect(editor.getByRole('button', { name: '保存档案' })).toBeVisible();
    await expect(editor.getByRole('button', { name: '复制 JSON' })).toBeHidden();
    await editor.getByText('档案工具', { exact: true }).click();
    await expect(editor.getByRole('button', { name: '复制 JSON' })).toBeVisible();
    await expect(page.locator('.rt-workspace-base')).not.toHaveAttribute('open', '');
  });

  test('手机收起选范围菜单后仍可编辑，键盘能在配置和只读回放间切换', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginAsAdmin(page);
    await page.goto('/routing');
    const rail = page.getByRole('navigation', { name: '路由分区' });
    const editor = page.getByRole('region', { name: '分层档案' });
    await rail.getByRole('button', { name: '收起路由菜单' }).click();
    await expect(rail.getByRole('button', { name: '展开路由菜单' })).toBeVisible();
    await expect(rail.getByRole('button', { name: '全局默认' })).toBeHidden();
    await expect(editor.getByRole('heading', { name: '全局默认', exact: true })).toBeVisible();

    const config = page.getByRole('tab', { name: '路由配置' });
    await config.focus();
    await config.press('ArrowRight');
    await expect(page.getByRole('tab', { name: '请求回放' })).toBeFocused();
    await expect(page.getByText('回放只读，不影响当前配置。')).toBeVisible();
    await expect(editor).toBeHidden();
    await page.getByRole('tab', { name: '请求回放' }).press('Home');
    await expect(config).toBeFocused();
    await expect(editor).toBeVisible();
  });
});
