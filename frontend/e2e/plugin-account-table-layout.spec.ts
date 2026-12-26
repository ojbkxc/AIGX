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
