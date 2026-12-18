import { expect, loginAsAdmin, test } from './fixtures';

const root = '/api/plugins/accounts/pre-enrollments';
const registry = /\/api\/plugins\/accounts\/pre-enrollments(?:\/[^/]+\/revoke)?$/;
const sources = '**/api/plugins/package/source-locks';

const pin = {
  id: 'fixture-plugin', version: '1.0.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 123,
};
const enrolled = {
  id: '00000000-0000-4000-8000-000000000001',
  instance_id: '00000000-0000-4000-8000-000000000002',
  revision: 1, status: 'pre_enrolled', source_lock: pin, runtime_authorized: false,
};

test('default suppliers do not load the optional registry or sources; disabled is not empty', async ({ page }) => {
  await loginAsAdmin(page);
  const requested: string[] = [];
  let disabled = true;
  await page.route(sources, route => {
    requested.push('sources');
    return route.fulfill({ json: { success: true, data: { mode: 'offline_source_evidence', locks: [] } } });
  });
  await page.route(registry, route => {
    requested.push('accounts');
    return disabled
      ? route.fulfill({ status: 503, json: { success: false } })
      : route.fulfill({ json: { success: true, data: { accounts: [] } } });
  });
  await page.goto('/channels?tab=accounts', { waitUntil: 'networkidle' });
  await expect(page.getByRole('tab', { name: '供应渠道', exact: true })).toHaveAttribute('aria-selected', 'true');
  expect(requested).toEqual([]);
  await page.getByRole('tab', { name: '插件账号预登记' }).click();
  await expect(page.getByText('当前部署未启用本地账号预登记。')).toBeVisible();
  await expect(page.getByText('暂无账号预登记。')).toHaveCount(0);
  expect(requested).toEqual(['accounts']);
  disabled = false;
  await page.getByRole('button', { name: '刷新列表' }).click();
  await expect(page.getByText('暂无账号预登记。')).toBeVisible();
  await expect(page.getByText('当前部署未启用本地账号预登记。')).toHaveCount(0);
  expect(requested).toEqual(['accounts', 'accounts']);
});

test('sends only selected source evidence and reloads a stale revoke without claiming success', async ({ page }) => {
  await loginAsAdmin(page);
  let rows: Array<typeof enrolled> = [];
  const writes: unknown[] = [];
  let sourceReads = 0;
  await page.route(sources, route => {
    sourceReads += 1;
    return route.fulfill({ json: { success: true, data: { mode: 'offline_source_evidence', locks: [pin] } } });
  });
  await page.route(registry, route => {
    const req = route.request();
    if (req.method() === 'GET') return route.fulfill({ json: { success: true, data: { accounts: rows } } });
    writes.push(req.postDataJSON());
    if (new URL(req.url()).pathname === root) {
      rows = [enrolled];
      return route.fulfill({ json: { success: true, data: { account: enrolled } } });
    }
    rows = [{ ...enrolled, revision: 2, status: 'revoked' }];
    return route.fulfill({ status: 409, json: { success: false } });
  });
  await page.goto('/channels?tab=plugin-accounts');
  await expect(page.getByText('暂无账号预登记。')).toBeVisible();
  expect(sourceReads).toBe(0);
  await page.getByRole('button', { name: '读取已记录的来源' }).click();
  await page.getByRole('combobox', { name: '来源记录' }).selectOption('0');
  await page.getByRole('button', { name: '保存预登记' }).click();
  await expect(page.getByText('已预登记 · 未启用')).toBeVisible();
  expect(writes).toEqual([pin]);
  await page.getByRole('button', { name: '撤销预登记' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  expect(writes).toEqual([pin]);
  await dialog.getByRole('button', { name: '撤销预登记' }).click();
  await expect(page.getByText('记录已变化，请核对更新后的列表。')).toBeVisible();
  await expect(page.getByText('已撤销', { exact: true })).toBeVisible();
  await expect(page.getByText('预登记已撤销。')).toHaveCount(0);
  expect(writes).toEqual([pin, { expected_revision: 1 }]);
});
