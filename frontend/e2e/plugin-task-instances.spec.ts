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

  await card.getByText('执行记录').click();
  await card.getByRole('button', { name: '清空记录' }).click();
  expect(writes.some(item => item.method === 'DELETE')).toBe(false);
  await card.getByRole('button', { name: '确认清空记录' }).click();
  await expect.poll(() => writes.some(item => item.method === 'DELETE' && item.path === '/api/task-jobs/job-1/runs')).toBe(true);

  await card.getByRole('button', { name: '删除' }).click();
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
