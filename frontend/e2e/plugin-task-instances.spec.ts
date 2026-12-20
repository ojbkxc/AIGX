import { expect, loginAsAdmin, test } from './fixtures';
import {
  emptyPluginState,
  installPluginMock,
  type TaskJobMock,
  type TaskPluginMock,
  type TaskRunMock,
} from './pluginFixtures';

// Browser wiring contracts for /plugin-tasks: these local API fixtures only
// prove the page sends the A2A v3.7.4 paths and renders only returned data.
const plugin: TaskPluginMock = {
  id: 'fixture-task', name: 'Fixture Task', description: 'fixture', version: '1.0.0', icon: '',
  defaultCron: '0 9 * * *', defaultTimezone: 'UTC', defaultTimeout: 30,
  domains: [], declaresNotify: false, declaresCaptcha: false,
  fields: [], actions: [], statusFields: [],
  archiveSha256: 'a'.repeat(64), moduleSha256: 'b'.repeat(64), runtimeReady: true,
  notifyChannel: 'not_configured', captchaChannel: 'not_configured',
};

const nextRunAt = Date.UTC(2026, 11, 21, 9);

function job(overrides: Partial<TaskJobMock> = {}): TaskJobMock {
  return {
    id: 'job-1', pluginId: 'fixture-task', name: 'Fixture Job', cronExpression: '0 9 * * *',
    timezone: 'UTC', timeoutSeconds: 30, enabled: true, values: { account: 'alice', count: 2 },
    savedSecrets: {}, statusSummary: {}, nextRunAt, lastRunAt: null, lastStatus: null,
    lastDurationMs: null, lastError: null, createdAt: 1, updatedAt: 2,
    ...overrides,
  };
}

const run: TaskRunMock = {
  id: 11, jobId: 'job-1', triggerType: 'manual', triggerLabel: '手动', status: 'success',
  startedAt: 1000, finishedAt: 1250, durationMs: 250, output: 'ran', error: null,
};

const taskField = (key: string, label: string, type: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  key, label, type, placeholder: '', description: '', required: false, secret: false, group: 'basic',
  defaultValue: null, min: null, max: null, unit: '', options: [], when: null, ...extra,
});

const taskAction = (id: string, label: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, label, variant: 'outline', placement: 'footer', attachToField: null, confirm: null,
  cooldownSeconds: null, ...extra,
});

const formPlugin: TaskPluginMock = {
  ...plugin,
  fields: [
    taskField('account', '账号', 'text', { placeholder: '输入账号', required: true }),
    taskField('retries', '重试次数', 'number', { defaultValue: 2, min: 0, max: 10, unit: '次' }),
    taskField('token', '令牌', 'password', { secret: true }),
    taskField('mode', '模式', 'select', {
      options: [{ value: 'daily', label: '每日' }, { value: 'hourly', label: '每小时' }],
    }),
    taskField('notify', '通知', 'switch', { group: 'advanced' }),
    taskField('notes', '备注', 'textarea', { group: 'advanced' }),
  ],
  actions: [taskAction('refresh-qr', '刷新二维码', { confirm: '确认刷新二维码？' })],
  statusFields: [{ key: 'last_checkin', label: '上次签到' }],
};

test('admin task page renders real instances and sends only real task API operations', async ({ page }) => {
  await loginAsAdmin(page);
  const state = emptyPluginState();
  state.taskPlugins = [plugin];
  state.taskJobs = [job()];
  state.taskRuns = { 'job-1': [run] };
  await installPluginMock(page, state);
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && (path.startsWith('/api/task-') || path.startsWith('/api/plugins/'))) {
      writes.push({ method: request.method(), path, body: request.postDataJSON() });
    }
  });

  await page.goto('/plugin-tasks');
  const instances = page.getByRole('region', { name: '任务实例' });
  await expect(instances.getByText('Fixture Task')).toBeVisible();
  await expect(instances.getByText('运行器已就绪')).toBeVisible();
  await expect(instances.getByText('Fixture Job')).toBeVisible();
  await expect(instances.getByText('2026-12-21T09:00:00.000Z')).toBeVisible();

  await instances.getByText('执行记录').click();
  await expect(instances.getByText(/成功/)).toBeVisible();
  await expect(instances.getByText(/250 ms/)).toBeVisible();
  await expect(instances.getByText('ran')).toBeVisible();

  const card = instances.locator('article').filter({ hasText: 'Fixture Job' });
  await card.getByLabel('Cron').fill('0 10 * * *');
  await card.getByRole('button', { name: '保存' }).click();
  await expect.poll(() => writes.some(item => item.method === 'PUT' && item.path === '/api/task-jobs/job-1')).toBe(true);
  expect(writes.find(item => item.method === 'PUT')).toMatchObject({
    body: {
      pluginId: 'fixture-task', name: 'Fixture Job', cronExpression: '0 10 * * *', timezone: 'UTC',
      timeoutSeconds: 30, enabled: true, values: { account: 'alice', count: 2 }, clearSecrets: [],
    },
  });

  await card.getByRole('button', { name: '运行' }).click();
  await expect.poll(() => writes.some(item => item.method === 'POST' && item.path === '/api/task-jobs/job-1/run')).toBe(true);

  await card.getByRole('button', { name: '停用' }).click();
  await expect.poll(() => writes.some(item => item.method === 'PATCH' && item.path === '/api/task-jobs/job-1')).toBe(true);
  expect(writes.find(item => item.method === 'PATCH')).toMatchObject({ body: { enabled: false } });

  const history = card.locator('details');
  if (!(await history.evaluate(node => (node as HTMLDetailsElement).open))) {
    await history.locator('summary').click();
  }
  await card.getByRole('button', { name: '清空记录' }).click();
  expect(writes.some(item => item.method === 'DELETE')).toBe(false);
  await card.getByRole('button', { name: '确认清空记录' }).click();
  await expect.poll(() => writes.some(item => item.method === 'DELETE' && item.path === '/api/task-jobs/job-1/runs')).toBe(true);

  const deleteButton = card.getByRole('button', { name: '删除', exact: true });
  const cancelDelete = card.getByRole('button', { name: '取消', exact: true });
  await expect(deleteButton).toBeEnabled();
  await deleteButton.focus();
  await page.keyboard.press('Enter');
  await expect(cancelDelete).toBeFocused();
  await expect(deleteButton).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(deleteButton).toBeFocused();
  await expect(card.getByRole('button', { name: '确认删除' })).toHaveCount(0);
  expect(writes.some(item => item.method === 'DELETE' && item.path === '/api/task-jobs/job-1')).toBe(false);
  await deleteButton.click();
  await card.getByRole('button', { name: '确认删除' }).click();
  await expect.poll(() => writes.some(item => item.method === 'DELETE' && item.path === '/api/task-jobs/job-1')).toBe(true);
});

test('admin task page reports an unavailable task instance API without fabricated rows', async ({ page }) => {
  await loginAsAdmin(page);
  await page.route('**/api/plugins/installs', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      success: true,
      data: { mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [] },
    }),
  }));
  await page.route(/\/api\/task-/, route => route.fulfill({
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ success: false, error: 'local sqlite only' }),
  }));
  await page.goto('/plugin-tasks');
  const instances = page.getByRole('region', { name: '任务实例' });
  await expect(instances.getByText('当前部署未开放定时任务实例接口。')).toBeVisible();
  await expect(instances.getByText('暂无记录')).toHaveCount(0);
  await expect(instances.getByRole('button', { name: '创建任务' })).toHaveCount(0);
  await expect(instances.getByRole('button', { name: '保存' })).toHaveCount(0);
});

test('admin creates a disabled instance from the approved plugin list', async ({ page }) => {
  await loginAsAdmin(page);
  const state = emptyPluginState();
  state.taskPlugins = [plugin];
  await installPluginMock(page, state);
  const createRequest = page.waitForRequest(request =>
    request.method() === 'POST' && new URL(request.url()).pathname === '/api/task-jobs');
  await page.goto('/plugin-tasks');
  const instances = page.getByRole('region', { name: '任务实例' });
  await expect(instances.getByText('没有已启用的定时任务插件。')).toHaveCount(0);
  await instances.getByRole('combobox').selectOption({ value: JSON.stringify(['fixture-task', '1.0.0']) });
  await instances.getByLabel('Cron').fill('0 10 * * *');
  await instances.getByLabel('计划时区').fill('UTC');
  await instances.getByRole('button', { name: '创建任务' }).click();
  const request = await createRequest;
  expect(request.postDataJSON()).toMatchObject({
    pluginId: 'fixture-task', name: 'Fixture Task', cronExpression: '0 10 * * *',
    timezone: 'UTC', timeoutSeconds: 30, enabled: false, values: {},
  });
  await expect(instances.locator('article')).toHaveCount(1);
  await expect(instances.locator('article')).toContainText('Fixture Task · 已禁用');
});

test('admin edits dynamic fields, keeps the secret boundary and triggers declared actions with QR outcome', async ({ page }) => {
  await loginAsAdmin(page);
  const state = emptyPluginState();
  state.taskPlugins = [formPlugin];
  state.taskJobs = [job({
    values: { account: 'alice', retries: 2, legacy: 'keep' },
    savedSecrets: { token: true },
    statusSummary: { last_checkin: '未登录' },
  })];
  state.taskRuns = { 'job-1': [run] };
  await installPluginMock(page, state);
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && path.startsWith('/api/task-')) {
      writes.push({ method: request.method(), path, body: request.postDataJSON() });
    }
  });

  await page.goto('/plugin-tasks');
  const instances = page.getByRole('region', { name: '任务实例' });
  const card = instances.locator('article').filter({ hasText: 'Fixture Job' });
  await expect(card).toBeVisible();
  await expect(card.getByText('上次签到')).toBeVisible();
  await expect(card.getByText('未登录')).toBeVisible();
  await expect(card.getByLabel('账号')).toHaveValue('alice');
  await expect(card.getByLabel('重试次数')).toHaveValue('2');
  await expect(card.getByLabel('令牌')).toHaveValue('');
  await expect(card.getByText('已加密保存')).toBeVisible();
  await expect(card.getByText('legacy')).toHaveCount(0);

  // Plain edits save without echoing or resending a blank secret.
  await card.getByLabel('账号').fill('bob');
  await card.getByRole('button', { name: '保存' }).click();
  await expect.poll(() => writes.filter(item => item.method === 'PUT').length).toBe(1);
  expect(writes.filter(item => item.method === 'PUT')[0]).toMatchObject({
    path: '/api/task-jobs/job-1',
    body: {
      pluginId: 'fixture-task', name: 'Fixture Job', cronExpression: '0 9 * * *', timezone: 'UTC',
      timeoutSeconds: 30, enabled: true,
      values: { account: 'bob', retries: 2, legacy: 'keep', notify: false },
      clearSecrets: [],
    },
  });

  // A newly typed secret is submitted once and never echoed back after reload.
  await card.getByLabel('令牌').fill('s3cret-new');
  await card.getByRole('button', { name: '保存' }).click();
  await expect.poll(() => writes.filter(item => item.method === 'PUT').length).toBe(2);
  expect(writes.filter(item => item.method === 'PUT')[1]).toMatchObject({
    body: { values: { account: 'bob', retries: 2, legacy: 'keep', notify: false, token: 's3cret-new' }, clearSecrets: [] },
  });
  await expect(card.getByLabel('令牌')).toHaveValue('');
  await expect(card.getByText('已加密保存')).toBeVisible();
  expect(await card.locator('input').evaluateAll(
    inputs => inputs.some(input => (input as HTMLInputElement).value.includes('s3cret-new')),
  )).toBe(false);
  await expect(instances.getByText('s3cret-new')).toHaveCount(0);

  // Clearing goes through clearSecrets instead of storing an empty plain value.
  await card.locator('[data-field-key="token"]').getByRole('button', { name: '清空' }).click();
  await card.getByRole('button', { name: '保存' }).click();
  await expect.poll(() => writes.filter(item => item.method === 'PUT').length).toBe(3);
  expect(writes.filter(item => item.method === 'PUT')[2]).toMatchObject({
    body: { values: { account: 'bob', retries: 2, legacy: 'keep', notify: false }, clearSecrets: ['token'] },
  });
  await expect(card.getByText('已加密保存')).toHaveCount(0);
  await expect(card.getByText('加密存储')).toBeVisible();

  // Declared action: confirmation first, then the real /action endpoint + QR outcome.
  await card.getByRole('button', { name: '刷新二维码' }).click();
  await expect(card.getByText('确认刷新二维码？')).toBeVisible();
  expect(writes.some(item => item.path.endsWith('/action'))).toBe(false);
  await card.getByRole('button', { name: '确认执行' }).click();
  await expect.poll(() => writes.some(item => item.method === 'POST' && item.path === '/api/task-jobs/job-1/action')).toBe(true);
  expect(writes.find(item => item.path === '/api/task-jobs/job-1/action')).toMatchObject({
    body: { actionId: 'refresh-qr', values: { account: 'bob', retries: 2, legacy: 'keep', notify: false } },
  });
  await expect(card.getByRole('img', { name: '交互二维码或验证图' })).toBeVisible();
  await expect(card.getByText('otpauth://fixture')).toBeVisible();
  await expect(card.getByText('扫码完成')).toBeVisible();
  await expect(card.getByText('已登录')).toBeVisible();
});

test('admin creates a task with declared dynamic fields and keeps the secret out of the response', async ({ page }) => {
  await loginAsAdmin(page);
  const state = emptyPluginState();
  state.taskPlugins = [formPlugin];
  await installPluginMock(page, state);
  const writes: Array<{ method: string; path: string; body: unknown }> = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && path.startsWith('/api/task-')) {
      writes.push({ method: request.method(), path, body: request.postDataJSON() });
    }
  });

  await page.goto('/plugin-tasks');
  const instances = page.getByRole('region', { name: '任务实例' });
  await instances.getByRole('combobox').selectOption({ value: JSON.stringify(['fixture-task', '1.0.0']) });
  await instances.getByLabel('Cron').fill('0 10 * * *');
  await instances.getByLabel('计划时区').fill('UTC');
  await expect(instances.getByLabel('账号')).toBeVisible();
  const create = instances.getByRole('button', { name: '创建任务' });
  await expect(create).toBeDisabled();
  await instances.getByLabel('账号').fill('new-user');
  await instances.getByLabel('令牌').fill('first-secret');
  await create.click();
  await expect.poll(() => writes.some(item => item.method === 'POST' && item.path === '/api/task-jobs')).toBe(true);
  expect(writes.find(item => item.method === 'POST' && item.path === '/api/task-jobs')).toMatchObject({
    body: {
      pluginId: 'fixture-task', name: 'Fixture Task', cronExpression: '0 10 * * *',
      timezone: 'UTC', timeoutSeconds: 30, enabled: false,
      values: { account: 'new-user', retries: 2, notify: false, token: 'first-secret' },
    },
  });
  const created = instances.locator('article');
  await expect(created).toHaveCount(1);
  await expect(created).toContainText('Fixture Task · 已禁用');
  await expect(created.getByLabel('账号')).toHaveValue('new-user');
  await expect(created.getByLabel('令牌')).toHaveValue('');
  await expect(created.getByText('已加密保存')).toBeVisible();
  await expect(instances.getByText('first-secret')).toHaveCount(0);
  expect(await created.locator('input').evaluateAll(
    inputs => inputs.some(input => (input as HTMLInputElement).value.includes('first-secret')),
  )).toBe(false);
});

for (const keepEmpty of [true, false]) {
  test(`an upgraded optional secret requires ${keepEmpty ? 'explicit discard' : 'new input'}`, async ({ page }) => {
    await loginAsAdmin(page);
    const state = emptyPluginState();
    state.taskPlugins = [{ ...plugin, version: '2.0.0', fields: [taskField('converted', '升级后的令牌', 'password', { secret: true })] }];
    state.taskJobs = [job({ values: { converted: 'old-fixture-ordinary-value', hidden: 17 } })];
    state.taskRuns = { 'job-1': [] };
    await installPluginMock(page, state);
    await page.goto('/plugin-tasks');

    const card = page.locator('article').filter({ hasText: 'Fixture Job' });
    const save = card.getByRole('button', { name: '保存', exact: true });
    await expect(card.getByLabel('升级后的令牌', { exact: true })).toHaveValue('');
    await expect(card.getByText('old-fixture-ordinary-value', { exact: true })).toHaveCount(0);
    await expect(save).toBeDisabled();
    if (keepEmpty) {
      await card.getByRole('checkbox', { name: '将 升级后的令牌 留空，不沿用旧值' }).check();
    } else {
      await card.getByLabel('升级后的令牌', { exact: true }).fill('new-fixture-secret');
    }
    const [put] = await Promise.all([
      page.waitForRequest(r => r.method() === 'PUT' && r.url().endsWith('/api/task-jobs/job-1')),
      save.click(),
    ]);
    expect(put.postDataJSON().values).toEqual(keepEmpty ? { hidden: 17 } : { hidden: 17, converted: 'new-fixture-secret' });
    expect(put.postDataJSON().clearSecrets).toEqual([]);
  });
}
