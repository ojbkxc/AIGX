import { expect, loginAsAdmin, test } from './fixtures';

const base = '/api/plugins/checkins';
const id = (suffix: string) => `00000000-0000-4000-8000-${suffix.padStart(12, '0')}`;
const row = (account_id: string, plugin_id: string, overrides: Record<string, unknown> = {}) => ({
  account_id, account_revision: 1, account_active: true, plugin_id, plugin_version: '1',
  package_digest: 'a'.repeat(64),
  capability: { state: 'supported', reason: 'provider_declares_checkin', method: 'checkin.claim' },
  plan: { cron: '0 8 * * *', timezone: 'UTC', auto_enabled: false, revision: 0, exists: false, updated_utc_ms: null },
  today: { day: (overrides.latest as { occurrence_day?: string } | null)?.occurrence_day ?? '2026-12-23', occurrence: overrides.latest ?? null }, latest: null, history_count: 0, ...overrides,
});
const occurrence = (status: string, verification: string | null = null) => ({
  occurrence_day: '2026-12-19', due_utc_ms: 1, trigger: 'manual', status,
  claimed_utc_ms: 1, started_utc_ms: null, finished_utc_ms: null,
  verification: verification ? { outcome: verification, at_utc_ms: 2 } : null,
});
const receipt = (overrides: Record<string, unknown> = {}) => ({
  id: 'batch-e2e-1', revision: 2, phase: 'running', total: 3, done: 1, failed: 0,
  remainingSeconds: 30, manualAccountIds: [], ...overrides,
});
const fence = (account_id: string) => ({
  account_id, account_revision: 1, account_generation: 1, authority_revision: 1,
  plan_revision: 0, package_digest: 'a'.repeat(64), occurrence_day: '2026-12-19',
});

test('real async batch progress shows manual handoff, filters derived status and returns to the batch anchor', async ({ page, pageErrors }) => {
  await loginAsAdmin(page, { sessions: [] });
  const doneId = id('1'), manualId = id('2'), unsupportedId = id('3');
  const done = row(doneId, 'done-plugin', { latest: occurrence('confirmed') });
  const manual = row(manualId, 'manual-plugin', { latest: occurrence('indeterminate', 'unknown') });
  const unsupported = row(unsupportedId, 'unsupported-plugin', {
    capability: { state: 'unsupported', reason: 'provider_declares_no_checkin', method: null, declared: null },
  });
  const writes: string[] = [];
  const reads: string[] = [];
  let latest = 'batch-e2e-1';
  await page.route('**' + base + '**', route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.method() !== 'GET') {
      writes.push(request.method() + ' ' + pathname);
      return route.fulfill({ status: 405, json: { success: false, error: 'read only' } });
    }
    reads.push(pathname);
    if (pathname === base) {
      return route.fulfill({ json: { success: true, data: {
        mode: 'admin_upstream_checkin', accounts: [done, manual, unsupported],
        host_available: true, customer_checkin_separate: true,
      } } });
    }
    if (pathname === base + '/batch/status' || pathname === base + '/batch/status/batch-e2e-1') {
      return route.fulfill({ json: { success: true, data: {
        receipt: receipt({ id: pathname.endsWith('/batch/status') ? latest : 'batch-e2e-1', manualAccountIds: [manualId] }),
      } } });
    }
    if (pathname === base + '/batch/status/batch-missing') {
      return route.fulfill({ json: { success: true, data: { receipt: null } } });
    }
    if (pathname === base + '/accounts/' + manualId) {
      return route.fulfill({ json: { success: true, data: { account: manual, history: [] } } });
    }
    if (pathname === base + '/history') {
      return route.fulfill({ json: { success: true, data: { events: [], next_cursor: null, retained_per_account: 50 } } });
    }
    if (pathname === base + '/vouchers/active') {
      return route.fulfill({ json: { success: true, data: { active: false } } });
    }
    if (pathname === base + '/schedules') {
      return route.fulfill({ json: { success: true, data: {
        mode: 'admin_upstream_checkin_platform_schedules', customer_checkin_separate: true, schedules: [],
      } } });
    }
    return route.fulfill({ status: 404, json: { success: false, error: 'not found' } });
  });

  await page.goto('/channels/checkins');
  const region = page.getByRole('region', { name: '异步批量签到' });
  await expect(region.getByText('运行中 · batch-e2e-1')).toBeVisible();
  await expect(region.getByText('1 / 3')).toBeVisible();
  await expect(region.getByText('30', { exact: true })).toBeVisible();
  await expect(region.getByRole('progressbar', { name: '批次进度' })).toHaveAttribute('value', '1');
  const manualLink = region.getByRole('link', { name: manualId });
  await expect(manualLink).toHaveAttribute('href', '/channels/checkins?account=' + manualId + '&batch=batch-e2e-1');
  await expect(region.getByText('结果待核对，需人工核对，不自动补签')).toBeVisible();

  const rowText = async (plugin: string) => page.getByRole('link', { name: new RegExp(plugin) }).locator('..');
  await expect(await rowText('done-plugin')).toContainText('已签');
  await expect(await rowText('manual-plugin')).toContainText('待人工处理');
  await expect(await rowText('unsupported-plugin')).toContainText('不适用');
  await expect(await rowText('unsupported-plugin')).not.toContainText('已签');

  const mobile = page.viewportSize()!.width <= 767;
  const toggle = page.getByRole('button', { name: '筛选', exact: true });
  if (mobile) {
    await expect(page.getByLabel('签到处理状态')).toBeHidden();
    await expect(page.getByLabel('按账号或插件搜索')).toBeVisible();
    await toggle.click();
  }
  await page.getByLabel('签到处理状态').selectOption('manual');
  await expect(page.getByRole('link', { name: /manual-plugin/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /done-plugin/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /unsupported-plugin/ })).toHaveCount(0);
  if (mobile) {
    await toggle.click();
    await page.getByRole('button', { name: '重置高级筛选' }).click();
    await expect(page.getByRole('link', { name: /done-plugin/ })).toBeVisible();
  } else await page.getByLabel('签到处理状态').selectOption('all');

  await manualLink.click();
  await expect(page.locator('[data-checkin-status="manual"]')).toContainText('待人工处理');
  await expect(page.locator('[data-checkin-status="manual"]')).toContainText('结果待核对，需人工核对，不自动补签');
  await expect(page.getByRole('link', { name: '返回签到中心' })).toHaveAttribute('href', '/channels/checkins');
  // 批次视图在签到中心由 ?batch= 深链承接（顶部即批次进度锚点）。
  const backToBatch = page.locator('nav[aria-label="返回"]').getByRole('link', { name: '返回签到中心' });
  await expect(backToBatch).toHaveAttribute('href', '/channels/checkins');
  await expect(page.getByRole('button', { name: '继续执行' })).toHaveCount(0);
  latest = 'batch-e2e-newer';
  await page.goto('/channels/checkins?batch=batch-e2e-1');
  const readsBeforeReturn = reads.length;
  await expect(page.locator('#batch-progress')).toBeVisible();
  await expect(page.getByRole('region', { name: '异步批量签到' }).getByText('运行中 · batch-e2e-1')).toBeVisible();
  expect(reads.slice(readsBeforeReturn)).toContain(base + '/batch/status/batch-e2e-1');
  expect(reads.slice(readsBeforeReturn)).not.toContain(base + '/batch/status');
  await page.goto('/channels/checkins?batch=batch-missing');
  await expect(page.locator('#batch-progress')).toContainText('暂无可确认的批次进度。');
  await expect.poll(() => reads.includes(base + '/batch/status/batch-missing')).toBe(true);
  expect(reads.slice(readsBeforeReturn)).not.toContain(base + '/batch/status');

  expect(writes).toEqual([]);
  expect(reads.every(path => path.startsWith(base))).toBe(true);
  expect(pageErrors, pageErrors.join('\n')).toEqual([]);
});

test('explicit async start, double-confirmed stop and leaving the page never stops the job', async ({ page, pageErrors }) => {
  await loginAsAdmin(page, { sessions: [] });
  const accountId = id('4');
  const account = row(accountId, 'async-fixture');
  const jobId = 'job-e2e-1';
  let started = false;
  let stopped = false;
  let startCalls = 0;
  let stopCalls = 0;
  const startBodies: unknown[] = [];
  const stopBodies: unknown[] = [];
  await page.route('**' + base + '**', route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.method() === 'POST' && pathname === base + '/batch/preview') {
      expect(request.postDataJSON()).toEqual({ accounts: [{ account_id: accountId, excluded: false }] });
      return route.fulfill({ json: { success: true, data: {
        mode: 'manual_preview',
        results: [{ account_id: accountId, outcome: 'eligible', fence: fence(accountId) }],
      } } });
    }
    if (request.method() === 'POST' && pathname === base + '/batch/start') {
      startCalls += 1;
      startBodies.push(request.postDataJSON());
      started = true;
      return route.fulfill({ json: { success: true, data: {
        receipt: receipt({ id: jobId, revision: 1, total: 1, done: 0, remainingSeconds: 45 }),
      } } });
    }
    if (request.method() === 'POST' && pathname === base + '/batch/stop') {
      stopCalls += 1;
      stopBodies.push(request.postDataJSON());
      stopped = true;
      return route.fulfill({ json: { success: true, data: {
        receipt: receipt({ id: jobId, revision: 2, phase: 'stopping', total: 1, done: 0, remainingSeconds: 0 }),
      } } });
    }
    if (request.method() === 'GET' && pathname === base) {
      return route.fulfill({ json: { success: true, data: {
        mode: 'admin_upstream_checkin', accounts: [account],
        host_available: true, customer_checkin_separate: true,
      } } });
    }
    if (request.method() === 'GET' && (pathname === base + '/batch/status' || pathname === base + '/batch/status/' + jobId)) {
      const current = !started
        ? null
        : !stopped
          ? receipt({ id: jobId, revision: 1, total: 1, done: 0, remainingSeconds: 45 })
          : receipt({ id: jobId, revision: 3, phase: 'cancelled', total: 1, done: 0, remainingSeconds: 0 });
      return route.fulfill({ json: { success: true, data: { receipt: current } } });
    }
    if (request.method() === 'GET' && pathname === base + '/history') {
      return route.fulfill({ json: { success: true, data: { events: [], next_cursor: null, retained_per_account: 50 } } });
    }
    if (request.method() === 'GET' && pathname === base + '/vouchers/active') {
      return route.fulfill({ json: { success: true, data: { active: false } } });
    }
    if (request.method() === 'GET' && pathname === base + '/schedules') {
      return route.fulfill({ json: { success: true, data: {
        mode: 'admin_upstream_checkin_platform_schedules', customer_checkin_separate: true, schedules: [],
      } } });
    }
    return route.fulfill({ status: 404, json: { success: false, error: 'not found' } });
  });

  await page.goto('/channels/checkins');
  await page.getByRole('button', { name: '批量签到', exact: true }).click();
  await page.getByRole('checkbox', { name: '选择账号 ' + accountId }).check();
  await page.getByRole('button', { name: '预检所选账号' }).click();
  await expect(page.getByRole('button', { name: '后台执行签到 (1)' })).toBeVisible();
  expect(startCalls).toBe(0);
  await page.getByRole('button', { name: '后台执行签到 (1)' }).click();
  await expect(page.getByText('已提交后台批次，进度见上方异步批量签到。')).toBeVisible();
  expect(startCalls).toBe(1);
  expect(startBodies).toEqual([{ accounts: [{ account_id: accountId, excluded: false, fence: fence(accountId) }] }]);
  const region = page.getByRole('region', { name: '异步批量签到' });
  await expect(region.getByText('运行中 · ' + jobId)).toBeVisible();

  // Leaving and returning only detaches the viewer; it must not stop the server-side job.
  await page.goto('/plugin-center');
  await page.goto('/channels/checkins');
  await expect(page.getByRole('region', { name: '异步批量签到' }).getByText('运行中 · ' + jobId)).toBeVisible();
  expect(stopCalls).toBe(0);
  expect(startCalls).toBe(1);

  const asyncRegion = page.getByRole('region', { name: '异步批量签到' });
  await asyncRegion.getByRole('button', { name: '停止此批次' }).click();
  expect(stopCalls).toBe(0);
  await asyncRegion.getByRole('button', { name: '确认停止' }).click();
  await expect(asyncRegion.getByText('正在停止 · ' + jobId)).toBeVisible();
  expect(stopCalls).toBe(1);
  expect(stopBodies).toEqual([{ id: jobId, expected_revision: 1 }]);
  await expect(asyncRegion.getByText('已停止 · ' + jobId)).toBeVisible();
  await expect(asyncRegion.getByRole('button', { name: /停止/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '继续执行' })).toHaveCount(0);
  expect(startCalls).toBe(1);
  expect(stopCalls).toBe(1);
  expect(pageErrors, pageErrors.join('\n')).toEqual([]);
});
