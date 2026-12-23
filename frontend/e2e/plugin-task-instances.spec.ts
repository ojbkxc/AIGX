import { expect, loginAsAdmin, test } from './fixtures';
import {
  emptyPluginState,
  installPluginMock,
  type TaskJobMock,
  type TaskPluginMock,
  type TaskRunMock,
} from './pluginFixtures';

// Browser wiring contracts for /scheduled-tasks (A2A v3.7.4 scheduled page 1:1):
// these local API fixtures only prove the page reads/sends the real
// `/api/task-plugins*` + `/api/task-jobs*` paths and renders only returned data.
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
    timezone: 'UTC', timeoutSeconds: 30, proxyId: '', enabled: true,
    values: { account: 'alice', count: 2 },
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

const rowOf = (page: import('@playwright/test').Page, name: string) =>
  page.getByTestId('scheduled-job-row').or(page.getByTestId('scheduled-job-card')).filter({ hasText: name });

async function openConfig(page: import('@playwright/test').Page, name: string) {
  await rowOf(page, name).getByRole('button', { name: '配置', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /配置与操作任务|新建定时任务/ });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Save the config dialog and wait for the page's follow-up GET /api/task-jobs. */
async function saveConfig(page: import('@playwright/test').Page, dialog: import('@playwright/test').Locator) {
  const reload = page.waitForResponse(r => r.url().endsWith('/api/task-jobs') && r.request().method() === 'GET');
  await dialog.getByRole('button', { name: '保存配置' }).click();
  await reload;
  await expect(dialog).toHaveCount(0);
}

test('admin scheduled tasks page renders real instances and sends only real task API operations', async ({ page }) => {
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

  await page.goto('/scheduled-tasks');
  await expect(page.getByTestId('scheduled-tasks-page')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: '定时任务' })).toBeVisible();
  if ((page.viewportSize()?.width ?? 1280) > 767) {
    for (const header of ['任务与状态', '执行计划', '网络代理', '最近执行', '启用', '操作']) {
      await expect(page.getByRole('columnheader', { name: header })).toBeVisible();
    }
  } else {
    await expect(page.getByTestId('scheduled-job-cards')).toBeVisible();
  }
  const row = rowOf(page, 'Fixture Job');
  await expect(row).toBeVisible();
  await expect(row.getByText('Fixture Task')).toBeVisible();
  await expect(row.getByText(/下次：/)).toBeVisible();
  // AIGX has no task proxy pool: the proxy column says so instead of faking a select.
  await expect(row.getByText('AIGX 无任务网络代理')).toBeVisible();

  // Task plugins tab shows the approved plugin metadata from the same API.
  await page.getByRole('group', { name: '定时任务视图切换' }).getByRole('button', { name: /任务插件/ }).click();
  const pluginCard = page.getByTestId('scheduled-plugin-card');
  await expect(pluginCard.getByText('Fixture Task')).toBeVisible();
  await expect(pluginCard.getByText('运行器已就绪')).toBeVisible();
  await page.getByRole('group', { name: '定时任务视图切换' }).getByRole('button', { name: /定时任务/ }).click();
  await expect(rowOf(page, 'Fixture Job')).toBeVisible();

  // Run history: real GET /runs, no delete until the admin asks for it.
  await rowOf(page, 'Fixture Job').getByRole('button', { name: '记录' }).click();
  const history = page.getByRole('dialog', { name: /运行记录 · Fixture Job/ });
  await expect(history).toBeVisible();
  await expect(history.getByText('成功')).toBeVisible();
  await expect(history.getByText('250ms')).toBeVisible();
  await expect(history.getByText('手动运行')).toBeVisible();
  await expect(history.getByText('ran')).toBeVisible();
  expect(writes.some(item => item.method === 'DELETE')).toBe(false);
  await history.getByRole('button', { name: '清空记录' }).click();
  const clearConfirm = page.getByRole('dialog', { name: '清空运行记录' });
  await expect(clearConfirm).toBeVisible();
  expect(writes.some(item => item.method === 'DELETE')).toBe(false);
  await clearConfirm.getByRole('button', { name: '确认清空' }).click();
  await expect.poll(() => writes.some(item => item.method === 'DELETE' && item.path === '/api/task-jobs/job-1/runs')).toBe(true);
  await history.getByRole('button', { name: '完成' }).click();
  await expect(history).toHaveCount(0);

  // Configure: modal prefills real job values and saves via PUT with the A2A body.
  const dialog = await openConfig(page, 'Fixture Job');
  await dialog.getByLabel('定时规则（Cron）').fill('0 10 * * *');
  await saveConfig(page, dialog);
  await expect.poll(() => writes.some(item => item.method === 'PUT' && item.path === '/api/task-jobs/job-1')).toBe(true);
  expect(writes.find(item => item.method === 'PUT')).toMatchObject({
    body: {
      pluginId: 'fixture-task', name: 'Fixture Job', cronExpression: '0 10 * * *', timezone: 'UTC',
      timeoutSeconds: 30, proxyId: '', enabled: true, values: { account: 'alice', count: 2 }, clearSecrets: [],
    },
  });
  await expect(rowOf(page, 'Fixture Job').getByText('0 10 * * *')).toBeVisible();

  // Run once through the real /run endpoint.
  await rowOf(page, 'Fixture Job').getByRole('button', { name: '运行', exact: true }).click();
  await expect.poll(() => writes.some(item => item.method === 'POST' && item.path === '/api/task-jobs/job-1/run')).toBe(true);

  // Toggle enabled via the row switch → PATCH {enabled:false}.
  await rowOf(page, 'Fixture Job').getByRole('switch', { name: '启用定时任务：Fixture Job' }).click();
  await expect.poll(() => writes.some(item => item.method === 'PATCH' && item.path === '/api/task-jobs/job-1')).toBe(true);
  expect(writes.find(item => item.method === 'PATCH')).toMatchObject({ body: { enabled: false } });

  // Delete: confirmation dialog first; cancelling sends nothing, confirming sends DELETE.
  const deleteButton = rowOf(page, 'Fixture Job').getByRole('button', { name: '删除', exact: true });
  await deleteButton.click();
  const confirm = page.getByRole('dialog', { name: '删除定时任务' });
  await expect(confirm).toBeVisible();
  expect(writes.some(item => item.method === 'DELETE' && item.path === '/api/task-jobs/job-1')).toBe(false);
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);
  expect(writes.some(item => item.method === 'DELETE' && item.path === '/api/task-jobs/job-1')).toBe(false);

  await rowOf(page, 'Fixture Job').getByRole('button', { name: '删除', exact: true }).click();
  await page.getByRole('dialog', { name: '删除定时任务' }).getByRole('button', { name: '确认删除' }).click();
  await expect.poll(() => writes.some(item => item.method === 'DELETE' && item.path === '/api/task-jobs/job-1')).toBe(true);
  await expect(page.getByTestId('scheduled-job-row').or(page.getByTestId('scheduled-job-card'))).toHaveCount(0);
});

test('admin scheduled tasks page reports an unavailable task API without fabricated rows', async ({ page }) => {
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
  await page.goto('/scheduled-tasks');
  await expect(page.getByRole('alert')).toContainText('local sqlite only');
  await expect(page.getByTestId('scheduled-job-row').or(page.getByTestId('scheduled-job-card'))).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('group', { name: '定时任务视图切换' }).getByRole('button', { name: /任务插件/ }).click();
  await expect(page.getByTestId('scheduled-plugin-card')).toHaveCount(0);
  await expect(page.getByTestId('scheduled-draft-card')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('admin creates a disabled instance from the approved plugin list', async ({ page }) => {
  await loginAsAdmin(page);
  const state = emptyPluginState();
  state.taskPlugins = [plugin];
  await installPluginMock(page, state);
  await page.goto('/scheduled-tasks');
  await expect(page.getByText('还没有定时任务')).toBeVisible();
  await page.getByRole('button', { name: '新建任务' }).first().click();
  const dialog = page.getByRole('dialog', { name: '新建定时任务' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('任务插件')).toHaveValue('fixture-task');
  await dialog.getByLabel('定时规则（Cron）').fill('0 10 * * *');
  await dialog.getByLabel('时区').selectOption('UTC');
  // Disable scheduling explicitly: a new task must not start enabled by accident.
  await dialog.getByRole('switch', { name: '启用定时调度' }).click();
  const createRequest = page.waitForRequest(request =>
    request.method() === 'POST' && new URL(request.url()).pathname === '/api/task-jobs');
  const reload = page.waitForResponse(r => r.url().endsWith('/api/task-jobs') && r.request().method() === 'GET');
  await dialog.getByRole('button', { name: '保存配置' }).click();
  const request = await createRequest;
  await reload;
  expect(request.postDataJSON()).toMatchObject({
    pluginId: 'fixture-task', name: 'Fixture Task', cronExpression: '0 10 * * *',
    timezone: 'UTC', timeoutSeconds: 30, proxyId: '', enabled: false, values: {}, clearSecrets: [],
  });
  const row = rowOf(page, 'Fixture Task');
  await expect(row).toHaveCount(1);
  await expect(row.locator('.scheduled-job-name')).toHaveText('Fixture Task');
  await expect(row.getByRole('switch', { name: '启用定时任务：Fixture Task' })).not.toBeChecked();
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

  await page.goto('/scheduled-tasks');
  const row = rowOf(page, 'Fixture Job');
  await expect(row).toBeVisible();
  await expect(row.getByText('上次签到：未登录')).toBeVisible();

  let dialog = await openConfig(page, 'Fixture Job');
  await expect(dialog.getByText('上次签到')).toBeVisible();
  await expect(dialog.getByText('未登录')).toBeVisible();
  await expect(dialog.getByLabel('账号')).toHaveValue('alice');
  await expect(dialog.getByLabel('重试次数')).toHaveValue('2');
  await expect(dialog.getByLabel('令牌')).toHaveValue('');
  await expect(dialog.getByText('已加密保存')).toBeVisible();
  await expect(dialog.getByText('legacy', { exact: true })).toHaveCount(0);

  // Plain edits save without echoing or resending a blank secret.
  await dialog.getByLabel('账号').fill('bob');
  await saveConfig(page, dialog);
  await expect.poll(() => writes.filter(item => item.method === 'PUT').length).toBe(1);
  const firstPut = writes.filter(item => item.method === 'PUT')[0] as { path: string; body: Record<string, unknown> };
  expect(firstPut.path).toBe('/api/task-jobs/job-1');
  expect(firstPut.body).toMatchObject({
    pluginId: 'fixture-task', name: 'Fixture Job', cronExpression: '0 9 * * *', timezone: 'UTC',
    timeoutSeconds: 30, enabled: true,
    values: { account: 'bob', retries: 2, legacy: 'keep', notify: false },
    clearSecrets: [],
  });
  expect((firstPut.body.values as Record<string, unknown>).token).toBeUndefined();

  // A newly typed secret is submitted once and never echoed back after reload.
  dialog = await openConfig(page, 'Fixture Job');
  await dialog.getByLabel('令牌').fill('s3cret-new');
  await saveConfig(page, dialog);
  await expect.poll(() => writes.filter(item => item.method === 'PUT').length).toBe(2);
  const secondPut = writes.filter(item => item.method === 'PUT')[1] as { body: Record<string, unknown> };
  expect(secondPut.body).toMatchObject({
    values: { account: 'bob', retries: 2, legacy: 'keep', notify: false, token: 's3cret-new' },
    clearSecrets: [],
  });
  await expect(page.getByText('s3cret-new')).toHaveCount(0);
  expect(await page.locator('input').evaluateAll(
    inputs => inputs.some(input => (input as HTMLInputElement).value.includes('s3cret-new')),
  )).toBe(false);

  dialog = await openConfig(page, 'Fixture Job');
  await expect(dialog.getByLabel('令牌')).toHaveValue('');
  await expect(dialog.getByText('已加密保存')).toBeVisible();

  // Clearing goes through clearSecrets instead of storing an empty plain value.
  await dialog.locator('[data-field-key="token"]').getByRole('button', { name: '清空' }).click();
  await saveConfig(page, dialog);
  await expect.poll(() => writes.filter(item => item.method === 'PUT').length).toBe(3);
  const thirdPut = writes.filter(item => item.method === 'PUT')[2] as { body: Record<string, unknown> };
  expect(thirdPut.body).toMatchObject({
    values: { account: 'bob', retries: 2, legacy: 'keep', notify: false },
    clearSecrets: ['token'],
  });
  expect((thirdPut.body.values as Record<string, unknown>).token).toBeUndefined();

  dialog = await openConfig(page, 'Fixture Job');
  await expect(dialog.getByText('已加密保存')).toHaveCount(0);
  await expect(dialog.getByText('加密存储')).toBeVisible();

  // Declared action: confirmation first, then the real /action endpoint + QR outcome.
  await dialog.getByRole('button', { name: '刷新二维码' }).click();
  const confirm = dialog.getByRole('alertdialog', { name: '刷新二维码' });
  await expect(confirm.getByText('确认刷新二维码？')).toBeVisible();
  expect(writes.some(item => item.path.endsWith('/action'))).toBe(false);
  await confirm.getByRole('button', { name: '确认执行' }).click();
  await expect.poll(() => writes.some(item => item.method === 'POST' && item.path === '/api/task-jobs/job-1/action')).toBe(true);
  expect(writes.find(item => item.path === '/api/task-jobs/job-1/action')).toMatchObject({
    body: { actionId: 'refresh-qr', values: { account: 'bob', retries: 2, legacy: 'keep', notify: false } },
  });
  await expect(dialog.getByRole('img', { name: '交互二维码或验证图' })).toBeVisible();
  await expect(dialog.getByText('otpauth://fixture')).toBeVisible();
  await expect(dialog.getByText('扫码完成')).toBeVisible();
  await expect(dialog.getByText('已登录')).toBeVisible();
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

  await page.goto('/scheduled-tasks');
  await page.getByRole('button', { name: '新建任务' }).first().click();
  const dialog = page.getByRole('dialog', { name: '新建定时任务' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('定时规则（Cron）').fill('0 10 * * *');
  await dialog.getByLabel('时区').selectOption('UTC');
  await expect(dialog.getByLabel('账号')).toBeVisible();
  await dialog.getByLabel('账号').fill('new-user');
  await dialog.getByLabel('令牌').fill('first-secret');
  await dialog.getByRole('switch', { name: '启用定时调度' }).click();
  const reload = page.waitForResponse(r => r.url().endsWith('/api/task-jobs') && r.request().method() === 'GET');
  await dialog.getByRole('button', { name: '保存配置' }).click();
  await reload;
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => writes.some(item => item.method === 'POST' && item.path === '/api/task-jobs')).toBe(true);
  const created = writes.find(item => item.method === 'POST' && item.path === '/api/task-jobs') as { body: Record<string, unknown> };
  expect(created.body).toMatchObject({
    pluginId: 'fixture-task', name: 'Fixture Task', cronExpression: '0 10 * * *',
    timezone: 'UTC', timeoutSeconds: 30, proxyId: '', enabled: false,
    values: { account: 'new-user', retries: 2, notify: false, token: 'first-secret' },
  });

  const row = rowOf(page, 'Fixture Task');
  await expect(row).toHaveCount(1);
  const edit = await openConfig(page, 'Fixture Task');
  await expect(edit.getByLabel('账号')).toHaveValue('new-user');
  await expect(edit.getByLabel('令牌')).toHaveValue('');
  await expect(edit.getByText('已加密保存')).toBeVisible();
  await expect(page.getByText('first-secret')).toHaveCount(0);
  expect(await page.locator('input').evaluateAll(
    inputs => inputs.some(input => (input as HTMLInputElement).value.includes('first-secret')),
  )).toBe(false);
});

for (const submitNew of [false, true]) {
  test(`an upgraded optional secret ${submitNew ? 'accepts new input' : 'never echoes or resubmits the legacy plain value'}`, async ({ page }) => {
    await loginAsAdmin(page);
    const state = emptyPluginState();
    state.taskPlugins = [{ ...plugin, version: '2.0.0', fields: [taskField('converted', '升级后的令牌', 'password', { secret: true })] }];
    state.taskJobs = [job({ values: { converted: 'old-fixture-ordinary-value', hidden: 17 } })];
    state.taskRuns = { 'job-1': [] };
    await installPluginMock(page, state);
    await page.goto('/scheduled-tasks');

    const dialog = await openConfig(page, 'Fixture Job');
    const secretInput = dialog.getByLabel('升级后的令牌', { exact: true });
    await expect(secretInput).toHaveValue('');
    await expect(dialog.getByText('old-fixture-ordinary-value', { exact: true })).toHaveCount(0);
    // The legacy plain value is never rendered or left in any input.
    expect(await page.locator('input').evaluateAll(
      inputs => inputs.some(input => (input as HTMLInputElement).value.includes('old-fixture-ordinary-value')),
    )).toBe(false);

    if (submitNew) {
      await secretInput.fill('new-fixture-secret');
    }
    const [put] = await Promise.all([
      page.waitForRequest(r => r.method() === 'PUT' && r.url().endsWith('/api/task-jobs/job-1')),
      dialog.getByRole('button', { name: '保存配置' }).click(),
    ]);
    const body = put.postDataJSON();
    expect(body.values).toEqual(submitNew ? { hidden: 17, converted: 'new-fixture-secret' } : { hidden: 17 });
    expect(body.clearSecrets).toEqual([]);
    expect(JSON.stringify(body)).not.toContain('old-fixture-ordinary-value');
  });
}
