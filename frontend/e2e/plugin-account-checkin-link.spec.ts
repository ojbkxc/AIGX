import { expect, loginAsAdmin, test } from './fixtures';

const providerAccounts = '/api/plugins/provider-accounts';
const checkins = '/api/plugins/checkins';
const provider = 'agent2api-wasm-codearts';
const tenant = 'default';
const label = '同名账号';
const linkedId = '00000000-0000-4000-8000-000000000041';
const pendingId = '00000000-0000-4000-8000-000000000042';
const enrollmentId = '00000000-0000-4000-8000-000000000043';
const digest = 'a'.repeat(64);
const lock = { id: provider, version: '0.1.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: digest, archive_sha256: digest, archive_bytes: 1024 };

function account(id: string, linked: boolean) {
  const generation = linked ? 2 : 1;
  return {
    id, label, tenant_id: tenant, provider, source_lock: lock, channel_id: 'codearts-fixture',
    ...(linked ? { pre_enroll_account_id: enrollmentId } : {}),
    status: linked ? 'active' : 'pending_login', revision: generation, generation,
    credential: { present: linked, version: linked ? 1 : null, updated_at_ms: linked ? 25 : null, expires_at_ms: null },
    dispatch: { eligible: linked, reason: linked ? 'eligible' : 'login_pending', tenant_id: tenant,
      account_id: id, channel_id: 'codearts-fixture', provider, generation },
    login_session: null, created_at_ms: 10, updated_at_ms: linked ? 25 : 10,
  };
}

const linked = account(linkedId, true);
const pending = account(pendingId, false);
const checkinAccount = {
  account_id: enrollmentId, account_revision: 1, account_active: true, plugin_id: provider,
  plugin_version: lock.version, package_digest: digest,
  capability: { state: 'supported', reason: 'provider_declares_checkin', method: 'checkin.claim' },
  plan: { cron: '0 8 * * *', timezone: 'UTC', auto_enabled: false, revision: 0, exists: false, updated_utc_ms: null },
  latest: null, history_count: 0,
};

function registry(row: ReturnType<typeof account>) {
  return {
    provider_account_id: row.id, tenant_id: row.tenant_id, provider: row.provider, plugin_id: row.source_lock.id,
    label: row.label, generation: row.generation, revision: row.revision, status: row.status,
    binding_state: row.pre_enroll_account_id ? 'linked' : 'unlinked', checkin_account_id: row.pre_enroll_account_id ?? null,
  };
}

function focused(row: ReturnType<typeof account>) {
  return new URLSearchParams({
    registry_account: row.id, tenant: row.tenant_id, provider: row.provider, generation: String(row.generation),
  });
}

test('new plugin account is visible in check-in by exact registry ID without starting or borrowing another account’s check-in', async ({ page }) => {
  await loginAsAdmin(page);
  const writes: string[] = [];
  const detailReads: string[] = [];
  const dataPlaneReads: string[] = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith('/v1/')) dataPlaneReads.push(path);
  });
  let coverageReads = 0;
  let overviewReads = 0;
  const plan = { plugin_id: provider, cron: '0 8 * * *', timezone: 'UTC', enabled: true,
    revision: 1, created_utc_ms: 1, updated_utc_ms: 2, summary: null };
  let created = false;
  let deleted = false;
  // The same fixture inventory serves both indexes; browser navigation cannot
  // create an enrollment, copy a sibling's binding, or execute a check-in.
  const visible = () => created && !deleted ? [linked, pending] : [linked];
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?(?:\?.*)?$/, route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const ok = (data: unknown) => route.fulfill({ json: { success: true, data } });
    if (req.method() !== 'GET') {
      writes.push(req.method() + ' ' + path);
      if (!created && req.method() === 'POST' && path === providerAccounts) {
        expect(req.postDataJSON()).toMatchObject({ provider, tenant_id: tenant, label, source_lock: lock });
        expect(req.postDataJSON().pre_enroll_account_id).toBeUndefined();
        created = true;
        return ok({ account: pending });
      }
      if (created && !deleted && req.method() === 'DELETE' && path === providerAccounts + '/' + pendingId) {
        expect(req.postDataJSON()).toEqual({ expected_revision: pending.revision });
        deleted = true;
        return ok({ account: pending });
      }
      return route.fulfill({ status: 405, json: { success: false } });
    }
    if (path === providerAccounts) return ok({ accounts: visible() });
    if (path === providerAccounts + '/create-options') return ok({ providers: [{
      provider, label: 'CodeArts', version: lock.version, family: 'agent', runtime_authorized: false,
      source_locks: [lock], pre_enrollments: [],
    }] });
    if (path === providerAccounts + '/connections') return ok({ connections: [] });
    if (path === providerAccounts + '/usage/snapshot') return ok({ at: null, results: [] });
    if (path === providerAccounts + '/groups' || path === providerAccounts + '/provider-groups') return ok({ groups: [] });
    if (path === providerAccounts + '/' + pendingId + '/login-methods') return ok({ methods: [] });
    const row = visible().find(candidate => path === providerAccounts + '/' + candidate.id);
    if (row) return ok({ account: row });
    return route.fulfill({ status: 404, json: { success: false } });
  });
  await page.route(/\/api\/plugins\/checkins(?:\/.*)?(?:\?.*)?$/, route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const ok = (data: unknown) => route.fulfill({ json: { success: true, data } });
    if (req.method() !== 'GET') {
      writes.push(req.method() + ' ' + path);
      return route.fulfill({ status: 405, json: { success: false } });
    }
    if (path === checkins) return ok({
      mode: 'admin_upstream_checkin', host_available: true, customer_checkin_separate: true,
      accounts: [checkinAccount], registry_accounts: visible().map(registry),
    });
    if (path === checkins + '/schedules') return ok({
      mode: 'admin_upstream_checkin_platform_schedules', customer_checkin_separate: true, schedules: [plan],
    });
    if (path === checkins + '/schedules/' + provider + '/results') {
      coverageReads++;
      return ok({ mode: 'admin_upstream_checkin_platform_schedule_results', customer_checkin_separate: true, schedule: plan,
        coverage: visible().map(row => ({ registry_account: registry(row), account_id: row.pre_enroll_account_id ?? null,
          state: row.pre_enroll_account_id ? 'not_configured' : 'not_linked', saved_plan: null })), results: [] });
    }
    if (path === checkins + '/schedule-plan-overview') {
      overviewReads++;
      return ok({ mode: 'admin_upstream_checkin_schedule_plan_overview', customer_checkin_separate: true,
        as_of_utc_ms: 100, master_enabled: false, plugins: [{ plugin_id: provider, platform_schedule: plan,
          groups: visible().map(row => {
            const bound = !!row.pre_enroll_account_id;
            return { kind: bound ? 'not_configured' : 'not_linked', cron: null, timezone: null, auto_enabled: null,
              window: null, accounts: [{ account_id: row.pre_enroll_account_id ?? null, registry_account: registry(row),
                plan_revision: bound ? 0 : null, updated_utc_ms: null, platform_relation: bound ? 'not_configured' : 'not_linked',
                effective_auto_enabled: bound ? false : null }] };
          }),
        }] });
    }
    if (path.startsWith(checkins + '/accounts/')) detailReads.push(path);
    if (path === checkins + '/accounts/' + enrollmentId) return ok({ account: checkinAccount, history: [] });
    return route.fallback();
  });

  await page.goto('/channels?tab=provider-accounts');
  const accounts = page.getByRole('region', { name: '账号', exact: true });
  const linkedRow = accounts.locator(`[data-account-id="${linkedId}"]`);
  const pendingRow = accounts.locator(`[data-account-id="${pendingId}"]`);
  await expect(linkedRow.getByText(label, { exact: true })).toBeVisible();
  await expect(pendingRow).toHaveCount(0);
  await accounts.getByRole('button', { name: '添加账号', exact: true }).click();
  const add = page.getByRole('dialog');
  await add.getByRole('button', { name: /CodeArts/ }).click();
  await add.getByLabel(/备注名（可选/).fill(label);
  await add.getByLabel('租户标识（可选）').fill(tenant);
  await add.getByRole('button', { name: '创建账号', exact: true }).click();
  await expect.poll(() => created).toBe(true);
  await page.reload();
  await expect(pendingRow.getByText(label, { exact: true })).toBeVisible();
  await expect(pendingRow.getByText('待登录', { exact: true })).toBeVisible();
  const pendingLink = pendingRow.getByRole('link', { name: '查看签到详情', exact: true });
  const linkedLink = linkedRow.getByRole('link', { name: '查看签到详情', exact: true });
  const pendingHref = '/channels/checkins?' + focused(pending).toString();
  const linkedHref = '/channels/checkins?' + focused(linked).toString();
  await expect(pendingLink).toHaveAttribute('href', pendingHref);
  await expect(linkedLink).toHaveAttribute('href', linkedHref);
  expect(writes).toEqual(['POST ' + providerAccounts]);

  await pendingLink.click();
  await expect(page).toHaveURL(new RegExp('registry_account=' + pendingId));
  await expect(page.getByText(pendingId, { exact: true })).toBeVisible();
  await expect(page.getByText('未关联签到记录', { exact: true })).toBeVisible();
  await expect(page.getByText(linkedId, { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '签到', exact: true })).toHaveCount(0);
  expect(detailReads).toEqual([]);

  await page.getByRole('link', { name: '前往账号页', exact: true }).click();
  const settings = page.getByRole('dialog');
  await expect(settings).toBeVisible();
  await expect(settings.getByText(pendingId, { exact: true })).toBeVisible();
  await expect(settings.getByText(linkedId, { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await linkedLink.click();
  await expect(page).toHaveURL(new RegExp('registry_account=' + linkedId));
  await expect(page.getByText(linkedId, { exact: true })).toBeVisible();
  await expect(page.getByText('支持签到', { exact: true })).toBeVisible();
  const enrollmentDetail = page.getByRole('link', { name: '查看签到详情', exact: true });
  await expect(enrollmentDetail).toHaveAttribute('href', '/channels/checkins?' + new URLSearchParams({ plugin: provider, account: enrollmentId }));
  expect(detailReads).toEqual([]);
  await enrollmentDetail.click();
  await expect(page).toHaveURL(new RegExp('[?&]account=' + enrollmentId));
  await expect(page.getByRole('region', { name: '上游签到', exact: true })).toContainText('插件声明支持签到');
  // React dev StrictMode can replay the same read. The assertion concerns the
  // target plus absence of any requests when opening stale/read-only views.
  expect([...new Set(detailReads)]).toEqual([checkins + '/accounts/' + enrollmentId]);
  const successfulDetailReads = detailReads.slice();
  expect(writes).toEqual(['POST ' + providerAccounts]);

  await page.getByRole('link', { name: '返回签到中心', exact: true }).click();
  await expect(page.getByRole('heading', { name: '插件账号', exact: true })).toBeVisible();
  await expect(page.getByText(pendingId, { exact: true })).toBeVisible();
  await expect(page.getByText(linkedId, { exact: true })).toBeVisible();

  // Existing platform plans do not automatically apply to new accounts. The
  // two same-name rows must resolve to distinct IDs on both desktop and mobile.
  await page.goto('/channels/checkins?tab=schedule&plugin=' + provider);
  expect(coverageReads).toBe(0);
  await page.getByRole('button', { name: '账号计划覆盖' }).click();
  const coverage = page.getByRole('region', { name: '账号计划覆盖' });
  const noBinding = coverage.getByRole('listitem').filter({ hasText: pendingId });
  const newBinding = coverage.getByRole('listitem').filter({ hasText: linkedId });
  await expect(noBinding).toContainText('未关联签到记录');
  await expect(noBinding.getByRole('link', { name: '编辑账号签到计划' })).toHaveCount(0);
  await expect(newBinding).toContainText('未配置账号计划');
  await expect(newBinding.getByRole('link', { name: '编辑账号签到计划' })).toHaveAttribute('href',
    '/channels/checkins?' + new URLSearchParams({ tab: 'schedule', plugin: provider, account: enrollmentId }));
  await coverage.getByRole('searchbox').fill(pendingId);
  await expect(coverage.getByRole('listitem')).toHaveCount(1);
  expect(coverageReads).toBe(1);
  expect(writes).toEqual(['POST ' + providerAccounts]);

  expect(overviewReads).toBe(0);
  await page.getByRole('button', { name: '实际账号计划总览' }).click();
  const overview = page.getByRole('region', { name: '实际账号计划总览' });
  const overviewLinked = overview.locator('.ck-schedule-line').filter({ hasText: linkedId });
  const overviewPending = overview.locator('.ck-schedule-line').filter({ hasText: pendingId });
  await expect(overviewLinked.getByRole('link', { name: '编辑账号签到计划' })).toHaveAttribute('href',
    '/channels/checkins?' + new URLSearchParams({ tab: 'schedule', plugin: provider, account: enrollmentId }));
  await expect(overviewPending.getByRole('link', { name: '编辑账号签到计划' })).toHaveCount(0);
  expect(overviewReads).toBe(1);
  expect(writes).toEqual(['POST ' + providerAccounts]);

  // A forged/stale generation cannot resolve from the display name or UUID alone.
  const stale = focused(linked);
  stale.set('generation', String(linked.generation + 1));
  await page.goto('/channels/checkins?' + stale.toString());
  await expect(page.getByText('未找到匹配的插件账号，请返回账号页重新打开。', { exact: true })).toBeVisible();
  await expect(page.getByText(enrollmentId, { exact: true })).toHaveCount(0);
  expect(detailReads).toEqual(successfulDetailReads);

  const recover = page.getByRole('alert').getByRole('link', { name: '前往账号页', exact: true });
  await expect(recover).toHaveAttribute('href', '/channels?tab=provider-accounts');
  await recover.click();
  await pendingRow.getByRole('button', { name: '更多操作', exact: true }).click();
  await page.getByRole('menuitem', { name: '删除', exact: true }).click();
  const confirm = page.getByRole('dialog');
  await expect(confirm).toContainText(pendingId);
  await confirm.getByRole('button', { name: '确认删除', exact: true }).click();
  await expect(pendingRow).toHaveCount(0);
  await page.goto(pendingHref);
  await expect(page.getByText('未找到匹配的插件账号，请返回账号页重新打开。', { exact: true })).toBeVisible();
  await expect(page.getByText(pendingId, { exact: true })).toHaveCount(0);
  await expect(page.getByText(linkedId, { exact: true })).toHaveCount(0);
  await page.getByRole('link', { name: '返回签到中心', exact: true }).click();
  await expect(page.getByText(linkedId, { exact: true })).toBeVisible();
  await expect(page.getByText(pendingId, { exact: true })).toHaveCount(0);

  expect(writes).toEqual(['POST ' + providerAccounts, 'DELETE ' + providerAccounts + '/' + pendingId]);
  expect(detailReads).toEqual(successfulDetailReads);
  expect(dataPlaneReads).toEqual([]);
});
