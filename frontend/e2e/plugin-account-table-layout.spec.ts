import { expect, loginAsAdmin, test } from './fixtures';

for (const theme of ['light', 'dark'] as const) {
  test(`plugin account table keeps a long identity inside its row in ${theme}`, async ({ page, isMobile }) => {
    await page.setViewportSize(isMobile ? { width: 320, height: 740 } : { width: 1024, height: 850 });
    await loginAsAdmin(page);
    await page.addInitScript(mode => localStorage.setItem('theme', mode), theme);
    const root = '/api/plugins/provider-accounts';
    const provider = 'fixture-provider';
    const tenant_id = 'default';
    const channel_id = 'fixture-channel';
    const source_lock = { id: provider, version: '1.0.0', target: 'wasm32-unknown-unknown',
      catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 128 };
    const accounts = [0, 1].map(index => {
      const id = `00000000-0000-4000-8000-00000000001${index}`;
      return {
        id, provider, tenant_id, channel_id, source_lock,
        label: `row-${index}-${'wideW'.repeat(11)}`,
        group: 'long-group'.repeat(6),
        revision: 1, generation: 1, status: 'pending_login',
        credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
        dispatch: { eligible: false, reason: 'login_pending', tenant_id, channel_id, provider, generation: 1, account_id: id },
        login_session: null, created_at_ms: 10 + index, updated_at_ms: 10 + index,
      };
    });
    let writes = 0;
    await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?(?:\?.*)?$/, route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (request.method() !== 'GET') { writes++; return route.fulfill({ status: 405 }); }
      const endpoints: Record<string, unknown> = {
        [root]: { accounts },
        [root + '/create-options']: { providers: [] },
        [root + '/usage/snapshot']: { at: null, results: [] },
        [root + '/connections']: { connections: [] },
        [root + '/groups']: { groups: [] },
        [root + '/provider-groups']: { groups: [], assignments: {} },
      };
      return path in endpoints ? route.fulfill({ json: { success: true, data: endpoints[path] } }) : route.fulfill({ status: 404 });
    });
    await page.goto('/channels?tab=provider-accounts');
    const account = accounts[0]!;
    const region = page.getByRole('region', { name: '账号', exact: true });
    const row = region.locator(`[data-account-id="${account.id}"]`);
    const identity = row.getByText(account.label, { exact: true });
    await expect(identity).toBeVisible();
    await expect(identity).toHaveCSS('text-overflow', 'ellipsis');
    expect(await identity.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(isMobile ? 320 : 1024);
    if (isMobile) {
      await expect(region.getByRole('table')).toHaveCount(0);
      const facts = row.locator('dl.pa-mobile-facts');
      await expect(facts.locator('dt').first()).toHaveText('有效期');
      await expect(facts.locator('dt').last()).toHaveText('模型目录');
      await expect(row.getByRole('button', { name: '设置', exact: true })).toBeVisible();
      const fit = await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth);
      expect(fit).toBe(true);
      await page.setViewportSize({ width: 390, height: 844 });
      // Two equal tracks on regular mobile, a single key/value track at 320px.
      await expect.poll(() => facts.locator('div').first().evaluate(el => {
        const next = el.nextElementSibling;
        return !!next && Math.abs(el.getBoundingClientRect().top - next.getBoundingClientRect().top) < 1;
      })).toBe(true);
    } else {
      const table = region.getByRole('table');
      const accountHead = table.locator('th[data-col="account"]');
      const cell = row.locator('td.cell-account');
      const order = row.locator('td.cell-order');
      const orderRect = (await order.boundingBox())!;
      const buttonRect = (await order.getByRole('button', { name: /^下移/ }).boundingBox())!;
      expect(buttonRect.x + buttonRect.width).toBeLessThanOrEqual(orderRect.x + orderRect.width + 1);
      expect((await accountHead.boundingBox())!.x).toBeCloseTo((await cell.boundingBox())!.x);
      expect((await accountHead.boundingBox())!.width).toBeCloseTo((await cell.boundingBox())!.width);
      await row.getByRole('button', { name: '设置', exact: true }).scrollIntoViewIfNeeded();
      await expect(row.getByRole('button', { name: '设置', exact: true })).toBeInViewport();
    }
    expect(writes).toBe(0);
  });
}

test('account identity cell uses current saved public profile and masks it on desktop and mobile', async ({ page, isMobile }) => {
  await page.setViewportSize(isMobile ? { width: 390, height: 844 } : { width: 1280, height: 850 });
  await loginAsAdmin(page);
  const root = '/api/plugins/provider-accounts';
  const provider = 'agent2api-wasm-codearts';
  const tenant_id = 'default';
  const source_lock = { id: provider, version: '1.0.0', target: 'wasm32-unknown-unknown',
    catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 128 };
  const accounts = [0, 1, 2].map(index => {
    const id = `00000000-0000-4000-8000-00000000002${index}`;
    return {
      id, provider, tenant_id, source_lock, label: index === 1 ? '我的备注' : null,
      revision: 2, generation: 2, status: 'active',
      credential: { present: true, version: 2, updated_at_ms: 1700000000000, expires_at_ms: null },
      dispatch: { eligible: true, reason: 'eligible', tenant_id, provider, generation: 2, account_id: id },
      login_session: null, created_at_ms: 10 + index, updated_at_ms: 20 + index,
    };
  });
  const account_profiles = accounts.map((a, index) => ({
    account_id: a.id, tenant_id, provider, revision: a.revision, generation: index === 2 ? 1 : a.generation,
    nickname: ['Alice Provider', 'Bob Provider', 'Stale Provider'][index],
    email: ['alice@example.test', 'bob@example.test', 'stale@example.test'][index],
  }));
  let writes = 0;
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?(?:\?.*)?$/, route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET') { writes++; return route.fulfill({ status: 405 }); }
    const endpoints: Record<string, unknown> = {
      [root]: { accounts, account_profiles },
      [root + '/create-options']: { providers: [] },
      [root + '/usage/snapshot']: { at: null, results: [] },
      [root + '/connections']: { connections: [] },
      [root + '/groups']: { groups: [] },
      [root + '/provider-groups']: { groups: [], assignments: {} },
    };
    return path in endpoints ? route.fulfill({ json: { success: true, data: endpoints[path] } }) : route.fulfill({ status: 404 });
  });
  await page.goto('/channels?tab=provider-accounts');
  const region = page.getByRole('region', { name: '账号', exact: true });
  const row = (index: number) => region.locator(`[data-account-id="${accounts[index]!.id}"]`);
  await expect(row(0).locator('.pa-acct-name')).toHaveText('Alice Provider');
  await expect(row(0).getByText('alice@example.test', { exact: true })).toBeVisible();
  await expect(row(1).locator('.pa-acct-name')).toHaveText('我的备注');
  await expect(row(1).getByText('Bob Provider', { exact: true })).toBeVisible();
  await expect(row(1).getByText('bob@example.test', { exact: true })).toBeVisible();
  await expect(row(2).locator('.pa-acct-name')).toHaveText(accounts[2]!.id);
  await expect(region.getByText('Stale Provider', { exact: true })).toHaveCount(0);
  await expect(row(0).getByText('bob@example.test')).toHaveCount(0);
  await region.getByRole('button', { name: '隐藏列表账号名' }).click();
  await expect(region.getByText('Alice Provider', { exact: true })).toHaveCount(0);
  await expect(region.getByText('bob@example.test', { exact: true })).toHaveCount(0);
  await expect(row(0).locator('.pa-acct-name')).not.toHaveAttribute('title', /Alice/);
  await region.getByRole('button', { name: '显示列表账号名' }).click();
  await expect(row(0).locator('.pa-acct-name')).toHaveText('Alice Provider');
  // A replacement login may keep its registry UUID; an ordinary metadata
  // revision does not replace it. Distinguish the two on a real page refresh.
  const pick = (index: number) => row(index).getByRole('checkbox', { name: /^选择 / });
  await pick(0).check();
  await pick(1).check();
  accounts[0]!.revision++;
  accounts[0]!.generation++;
  accounts[0]!.dispatch.generation = accounts[0]!.generation;
  accounts[1]!.revision++;
  await region.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(row(0).locator('.pa-acct-name')).toHaveText(accounts[0]!.id);
  await expect(pick(0)).not.toBeChecked();
  await expect(pick(1)).toBeChecked();
  expect(writes).toBe(0);
});
