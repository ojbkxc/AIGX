import { expect, loginAsAdmin, loginAsUser, test } from './fixtures';

const rows = [
  { id: 'owner', name: 'ojbkxc', group: 'prod', status: 'active', key: 'sk-own…', user_email: 'ojbkxc@example.test' },
  { id: 'unbound-a', name: 'ojbkxc', group: 'prod', status: 'disabled', key: 'sk-fixture-a…', user_email: '' },
  { id: 'unbound-b', name: 'ojbkxc', group: 'prod', status: 'active', key: 'sk-fixture-b…' },
];

test('exact admin owner filter separates one owner from three identical names', async ({ page }) => {
  await loginAsAdmin(page);
  await page.route(/\/api\/tokens(?:\?|$)/, route => route.fulfill({ json: {
    success: true, data: new URL(route.request().url()).searchParams.get('all') === '1' ? rows : rows.slice(0, 1),
  } }));
  await page.goto('/keys');
  const tableRows = page.locator('.keys-table tbody tr');
  const title = page.getByRole('textbox', { name: '搜索名称、分组或脱敏密钥' });
  const owner = page.getByRole('textbox', { name: '所属用户邮箱（精确匹配）' });
  await title.fill('ojbkxc');
  await expect(tableRows).toHaveCount(3);
  await tableRows.nth(1).locator('td.col-select input').check();
  await owner.fill('ojbkxc');
  await expect(tableRows.filter({ hasText: 'ojbkxc' })).toHaveCount(0);
  await expect(page.getByText('无匹配结果', { exact: true })).toBeVisible();
  await owner.fill('  OJBKXC@EXAMPLE.TEST ');
  await expect(tableRows).toHaveCount(1);
  await expect(tableRows.first()).toContainText('ojbkxc@example.test');
  await title.fill('no matching name');
  await expect(tableRows.filter({ hasText: 'ojbkxc' })).toHaveCount(0);
  await title.fill('prod');
  await expect(tableRows).toHaveCount(1);
  const status = page.getByRole('group', { name: '按状态筛选' });
  const toggle = page.getByRole('button', { name: '筛选', exact: true });
  const narrow = (page.viewportSize()?.width ?? 1280) <= 767;
  await expect(toggle).toHaveAttribute('aria-expanded', String(!narrow));
  if (narrow) {
    await expect(status).toBeHidden();
    await toggle.click();
  }
  await expect(status).toBeVisible();
  await status.getByRole('button', { name: '停用', exact: true }).click();
  await expect(tableRows.filter({ hasText: 'ojbkxc' })).toHaveCount(0);
  await toggle.click();
  await expect(status).toBeHidden();
  await expect(toggle.locator('.filter-disclosure-count')).toHaveText('1');
  await page.getByRole('button', { name: '重置高级筛选' }).click();
  await expect(toggle).toBeFocused();
  await expect(toggle.locator('.filter-disclosure-count')).toHaveCount(0);
  await expect(title).toHaveValue('prod');
  await expect(owner).toHaveValue('  OJBKXC@EXAMPLE.TEST ');
  await expect(tableRows).toHaveCount(1);
  await toggle.click();
  await expect(status.getByRole('button', { name: '全部', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await owner.fill('');
  await expect(tableRows).toHaveCount(3);
  await expect(tableRows.nth(1).locator('td.col-select input')).not.toBeChecked();
  await owner.fill('ojbkxc@example.test');
  await page.getByRole('button', { name: '只看自己的' }).click();
  await expect(owner).toHaveCount(0);
  await page.getByRole('button', { name: '查看全部用户' }).click();
  await expect(owner).toHaveValue('');
  await expect(tableRows).toHaveCount(3);
});

test('ordinary users cannot see owner filter or request all-user tokens', async ({ page }) => {
  await loginAsUser(page);
  const requests: string[] = [];
  await page.route(/\/api\/tokens(?:\?|$)/, route => {
    requests.push(new URL(route.request().url()).search);
    return route.fulfill({ json: { success: true, data: rows.slice(0, 1) } });
  });
  await page.goto('/keys');
  await expect(page.locator('.keys-table tbody tr')).toHaveCount(1);
  await expect(page.getByRole('textbox', { name: '所属用户邮箱（精确匹配）' })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '搜索名称、分组或脱敏密钥' })).toBeVisible();
  if ((page.viewportSize()?.width ?? 1280) <= 767) {
    await expect(page.getByRole('button', { name: '筛选', exact: true })).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.keys-filterbar')).toBeHidden();
  }
  expect(requests).toEqual(['']);
});
