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

test('loads the manual draft only on demand, preserves IDs, and reconciles conflict and revocation', async ({ page }) => {
  await loginAsAdmin(page);
  const catalogPath = `${root}/${enrolled.id}/catalog`;
  const writes: unknown[] = [];
  let reads = 0;
  let revoked = false;
  let rev = 0;
  let modelIds: string[] = [];
  await page.route(registry, route => route.fulfill({ json: { success: true, data: {
    accounts: [revoked ? { ...enrolled, revision: 2, status: 'revoked' } : enrolled],
  } } }));
  await page.route(`**${catalogPath}`, route => {
    const request = route.request();
    const envelope = () => ({ success: true, data: { catalog: {
      account_id: enrolled.id, account_revision: enrolled.revision, instance_id: enrolled.instance_id,
      source_lock: pin, origin: 'manual_staging', published: false, catalog_revision: rev, model_ids: modelIds,
      state: 'draft', sync_state: 'manual', sync_error: null, customer_visible: false,
      route_eligible: false, route_version: 0, approved_model_ids: [], approved_aliases: [],
      route_preflight: modelIds.map(id => ({ model_id: id, route_eligible: false, reason: 'model_not_approved' })),
      publication_blockers: ['model_not_approved'], published_models: [],
    } } });
    if (request.method() === 'GET') {
      reads += 1;
      return revoked ? route.fulfill({ status: 409, json: { success: false } }) : route.fulfill({ json: envelope() });
    }
    expect(request.method()).toBe('PUT');
    const input = request.postDataJSON();
    writes.push(input);
    if (writes.length === 1) {
      rev = 1;
      modelIds = input.model_ids;
      return route.fulfill({ json: envelope() });
    }
    if (writes.length === 2) {
      rev = 2;
      modelIds = ['Concurrent/Model'];
    } else {
      revoked = true;
    }
    return route.fulfill({ status: 409, json: { success: false } });
  });

  await page.goto('/channels?tab=plugin-accounts');
  await expect(page.getByText('已预登记 · 未启用')).toBeVisible();
  expect(reads).toBe(0);
  await page.getByRole('button', { name: '模型草稿', exact: true }).click();
  const panel = page.getByRole('region', { name: '模型草稿' });
  const ids = panel.getByRole('textbox', { name: '模型标识（每行一个）' });
  const save = panel.getByRole('button', { name: '保存模型草稿' });
  await expect(ids).toHaveValue('');
  expect(reads).toBe(1);
  await ids.fill(' Vendor/Alpha');
  await expect(save).toBeDisabled();
  await ids.fill('Vendor/Alpha\nvendor/Alpha');
  await save.click();
  await expect(panel.getByText('模型草稿已保存，仍未发布。')).toBeVisible();
  expect(writes).toEqual([{ model_ids: ['Vendor/Alpha', 'vendor/Alpha'], expected_account_revision: 1, expected_catalog_revision: 0 }]);
  await ids.fill('Other/Model');
  await save.click();
  await expect(ids).toHaveValue('Concurrent/Model');
  await expect(panel.getByText('草稿版本已变化；本次未保存，请核对草稿。')).toBeVisible();
  await expect(panel.getByText('模型草稿已保存，仍未发布。')).toHaveCount(0);
  await ids.fill('Late/Model');
  await save.click();
  await expect(page.getByText('已撤销', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '模型草稿', exact: true })).toHaveCount(0);
  await expect(panel).toHaveCount(0);
});
