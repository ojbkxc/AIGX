import { expect, loginAsAdmin, test } from './fixtures';

test('订单筛选保留搜索，手机收起后可重置账号条件', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/orders-admin');
  const mobile = page.viewportSize()!.width <= 767;
  for (const tab of ['充值订单', '订阅订单']) {
    await page.getByRole('tab', { name: tab }).click();
    const panel = page.getByRole('tabpanel');
    const toggle = panel.getByRole('button', { name: '筛选', exact: true });
    const search = panel.getByLabel('搜索' + tab);
    await expect(toggle).toHaveAttribute('aria-expanded', String(!mobile));
    await search.fill('demo');
    const account = panel.getByLabel('按邮箱或用户名筛选');
    if (mobile) {
      await expect(account).toBeHidden();
      await toggle.click();
    }
    await account.fill('example');
    await toggle.click();
    if (mobile) {
      await expect(account).toBeHidden();
      await expect(toggle.locator('.filter-disclosure-count')).toHaveText('1');
      await panel.getByRole('button', { name: '重置高级筛选' }).click();
      await toggle.click();
      await expect(account).toHaveValue('');
    } else {
      await expect(account).toBeVisible();
    }
    await expect(search).toHaveValue('demo');
  }
});
