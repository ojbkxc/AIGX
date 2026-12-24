import { expect, loginAsAdmin, test } from './fixtures';

const root = '/api/plugins/provider-accounts';
const accountId = '00000000-0000-4000-8000-000000000016';
const provider = 'example-provider';
const lock = { id: 'fixture-provider', version: '1.0.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 123 };

test('account menu: browse by keyboard, filter, and dismiss add without changing any account', async ({ page, isMobile }) => {
  await loginAsAdmin(page);
  const writes: string[] = [];
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?(?:\?.*)?$/, async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET') {
      writes.push(req.method() + ' ' + path);
      return route.fulfill({ status: 405, json: { success: false } });
    }
    if (path === root) {
      const accounts = [provider, 'second-provider', 'third-provider'].map((provider, index) => {
        const id = accountId.slice(0, -1) + String(6 + index);
        return {
      id, provider, tenant_id: 'default', channel_id: 'channel-fixture', source_lock: lock,
      revision: 1, generation: 1, status: 'pending_login',
      credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
      dispatch: { eligible: false, reason: 'login_pending', tenant_id: 'default', account_id: id,
        channel_id: 'channel-fixture', provider, generation: 1 },
      login_session: null, created_at_ms: 10, updated_at_ms: 10,
        };
      });
      return route.fulfill({ json: { success: true, data: { accounts } } });
    }
    if (path === root + '/create-options') return route.fulfill({ json: { success: true, data: { providers: [] } } });
    // 账号页首屏并发读取的三个新接口（连接数 / 用量快照 / 自定义分组）：按真实契约给空读数。
    if (path === root + '/connections') return route.fulfill({ json: { success: true, data: { connections: [] } } });
    if (path === root + '/usage/snapshot') return route.fulfill({ json: { success: true, data: { at: null, results: [] } } });
    if (path === root + '/groups') return route.fulfill({ json: { success: true, data: { groups: [] } } });
    return route.fulfill({ status: 404, json: { success: false } });
  });
  await page.goto('/plugins');
  const accountTab = page.getByRole('navigation', { name: '插件工作台' }).getByRole('link', { name: '账号', exact: true });
  await accountTab.click();
  await expect(accountTab).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(/\/channels\?tab=provider-accounts$/);
  const accounts = page.getByRole('region', { name: '账号', exact: true });
  const band = accounts.getByRole('button', { name: '折叠 ' + provider, exact: true });
  await expect(band).toHaveAttribute('aria-expanded', 'true');
  await band.focus();
  await band.press('Enter');
  const reopen = accounts.getByRole('button', { name: '展开 ' + provider, exact: true });
  await expect(reopen).toHaveAttribute('aria-expanded', 'false');
  await reopen.press('Space');
  await expect(band).toHaveAttribute('aria-expanded', 'true');

  if (isMobile) {
    await expect(accounts.getByRole('table')).toHaveCount(0);
    const card = accounts.locator('article[data-account-id="' + accountId + '"]');
    await expect(card.getByRole('button', { name: '设置', exact: true })).toBeVisible();
    const fit = await card.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= document.documentElement.clientWidth + 1;
    });
    expect(fit).toBe(true);
    const filter = accounts.getByRole('button', { name: '筛选', exact: true });
    await filter.click();
    const sheet = page.getByRole('dialog', { name: '筛选账号' });
    const checkbox = sheet.getByRole('checkbox', { name: new RegExp(provider) });
    await checkbox.check();
    await sheet.getByRole('checkbox', { name: /second-provider/ }).check();
    await sheet.getByRole('button', { name: '完成' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(card).toBeVisible();
    await expect(accounts.getByRole('article')).toHaveCount(2);
    await accounts.getByRole('button', { name: /筛选.*1/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: '重置' }).click();
    await expect(page.getByRole('dialog').getByRole('checkbox', { checked: true })).toHaveCount(0);
    // All three accounts have no credential expiry or numeric balance observation.
    // Combining facets and resetting is local-only, including the empty-list case.
    await sheet.getByRole('combobox', { name: '凭据有效期' }).selectOption('soon');
    await sheet.getByRole('combobox', { name: '余额读数' }).selectOption('observed');
    await sheet.getByRole('button', { name: '完成' }).click();
    await expect(accounts.getByText('没有匹配的账号')).toBeVisible();
    await accounts.getByRole('button', { name: /筛选.*2/ }).click();
    await sheet.getByRole('combobox', { name: '凭据有效期' }).selectOption('no_date');
    await sheet.getByRole('combobox', { name: '余额读数' }).selectOption('no_reading');
    await sheet.getByRole('button', { name: '完成' }).click();
    await expect(accounts.getByRole('article')).toHaveCount(3);
    await accounts.getByRole('button', { name: /筛选.*2/ }).click();
    await sheet.getByRole('button', { name: '重置' }).click();
    await expect(sheet.getByRole('combobox', { name: '凭据有效期' })).toHaveValue('all');
    await expect(sheet.getByRole('combobox', { name: '余额读数' })).toHaveValue('all');
    await page.getByRole('dialog').getByRole('button', { name: '完成' }).click();
  } else {
    await expect(accounts.getByRole('table')).toBeVisible();
  }
  const search = accounts.getByRole('textbox', { name: '搜索账号' });
  await search.fill('nonexistent-fixture');
  // 桌面空态「当前筛选条件下没有账号」，移动端复用 AccountMobileEmpty「没有匹配的账号」。
  await expect(accounts.getByText(/当前筛选条件下没有账号|没有匹配的账号/)).toBeVisible();
  await search.fill('');
  await expect(band).toBeVisible();

  const add = accounts.getByRole('button', { name: '添加账号', exact: true });
  await add.focus();
  await add.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  await dialog.getByRole('button', { name: '取消' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(add).toBeFocused();
  expect(writes).toEqual([]);
});
