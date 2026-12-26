import { expect, loginAsAdmin, test } from './fixtures';

test('plugin accounts: sorting today’s reading is local and only compares the chosen unit', async ({ page, isMobile }) => {
  await loginAsAdmin(page);
  const now = Date.parse('2026-12-26T13:00:00Z');
  await page.clock.setFixedTime(now);
  const reset = await page.evaluate(ms => { const date = new Date(ms); date.setHours(24, 0, 0, 0); return date.getTime(); }, now);
  const root = '/api/plugins/provider-accounts';
  const provider = 'daily-fixture', tenant_id = 'default', channel_id = 'fixture-channel', generation = 1;
  const source_lock = { id: provider, version: '1.0.0', target: 'wasm32-unknown-unknown',
    catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 128 };
  const accounts = Array.from({ length: 4 }, (_, i) => {
    const id = '00000000-0000-4000-8000-00000000000' + i;
    return { id, label: 'daily-' + i, tenant_id, channel_id, provider, source_lock, generation, revision: 1,
      status: 'active', credential: { present: true, version: 1, updated_at_ms: now - 100, expires_at_ms: null },
      dispatch: { eligible: true, reason: 'eligible', tenant_id, channel_id, provider, generation, account_id: id },
      login_session: null, created_at_ms: 10 + i, updated_at_ms: 10 + i };
  });
  const writes: string[] = [];
  const results = accounts.slice(1).map((a,i) => ({ account_id: a.id, provider, supported: true, fields: { generation, checked_at: now },
    daily_usage: { account_id: a.id, tenant_id, provider, generation, started_at_ms: now - 10,
      checked_at_ms: now, resets_at_ms: reset, used: [100,0,5][i], unit: ['USD','points','points'][i] } }));
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?(?:\?.*)?$/, async route => {
    const request = route.request();
    if (request.method() !== 'GET') { writes.push(request.method()); return route.fulfill({ status: 405 }); }
    const path = new URL(request.url()).pathname;
    const endpoints: Record<string, unknown> = { [root]: { accounts }, [root + '/create-options']: { providers: [] },
      [root + '/usage/snapshot']: { at: now, results }, [root + '/connections']: { connections: [] },
      [root + '/groups']: { groups: [] }, [root + '/provider-groups']: { groups: [], assignments: {} } };
    return path in endpoints ? route.fulfill({ json: { success: true, data: endpoints[path] } }) : route.fulfill({ status: 404 });
  });
  await page.goto('/plugins');
  await page.getByRole('navigation', { name: '插件工作台' }).getByRole('link', { name: '账号', exact: true }).click();
  const area = page.getByRole('region', { name: '账号', exact: true });
  const list = area.locator('[data-account-id]');
  await expect(list).toHaveCount(4);
  const ids = () => list.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-account-id')));
  const original = await ids();
  if (!isMobile) {
    await area.getByRole('button', { name: '列设置' }).click();
    await page.getByRole('checkbox', { name: '显示：今日消耗' }).check();
    await page.keyboard.press('Escape');
  }
  const select = area.getByRole('combobox', { name: '组内今日用量降序' });
  await select.selectOption('points');
  const selected = [accounts[3]!.id, accounts[2]!.id];
  await expect.poll(ids).toEqual([...selected, ...original.filter(id => !selected.includes(id!))]);
  await expect(list.nth(1)).toContainText('0 points');
  await select.selectOption('');
  await expect.poll(ids).toEqual(original);
  expect(writes).toEqual([]);
});
