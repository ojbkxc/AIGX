import { expect, loginAsAdmin, loginAsUser, test } from './fixtures';
import { emptyMagpieCatalog, emptyPluginState, installPluginMock } from './pluginFixtures';

// Browser navigation contracts only: these are local API fixtures, not evidence
// that any upstream package, supplier account or customer route actually works.
const workspaces = [
  ['插件安装管理', '/plugin-installations'],
  ['插件定时任务', '/plugin-tasks'],
  ['插件账号', '/channels?tab=provider-accounts'],
  ['插件账号预登记与模型审核', '/channels?tab=plugin-accounts'],
  ['模型管理', '/model-manage'],
  ['路由网络', '/routing?tab=plugins'],
  ['上游签到', '/channels/checkins'],
] as const;

test('admin can traverse all plugin workspaces without submitting changes or invoking a model', async ({ page }) => {
  await loginAsAdmin(page);
  const state = emptyPluginState();
  state.checkins = [{
    account_id: 'fixture-account', plugin_id: 'fixture-provider', plugin_version: '1.0',
    package_digest: 'b'.repeat(64), account_revision: 1, account_active: true,
    capability: { state: 'unsupported', reason: 'provider_declares_no_checkin', method: null, declared: null },
    plan: { cron: '0 8 * * *', timezone: 'Asia/Shanghai', auto_enabled: false, revision: 0, exists: false, updated_utc_ms: null },
    latest: null, history_count: 0, calendar_window: null,
  }];
  await installPluginMock(page, state);
  const unexpected: string[] = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if ((path.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method())) || path.startsWith('/v1/'))
      unexpected.push(req.method() + ' ' + path);
  });
  await page.goto('/plugin-center');
  await expect(page.getByRole('link', { name: '喜鹊插件管理', exact: true })).toHaveCount(0);
  for (const [label, url] of workspaces) {
    const link = page.getByTestId('plugin-overview-page').getByRole('link', { name: label, exact: true }).first();
    await expect(link).toHaveAttribute('href', url);
    await link.click();
    await expect(page).toHaveURL(current => current.pathname + current.search === url);
    // Pages use h1 (PageHeader) or h2 (e.g. accounts pane); either way a visible
    // main heading proves the workspace rendered instead of a blank route.
    await expect(page.locator('main h1, main h2').first()).toBeVisible();
    if (url === '/routing?tab=plugins') {
      await expect(page.getByRole('tab', { name: '插件路由', exact: true })).toHaveAttribute('aria-selected', 'true');
    }
    if (url === '/plugin-tasks') {
      // /plugin-tasks now serves the A2A aligned scheduled page (same as /scheduled-tasks).
      await expect(page.getByRole('heading', { level: 1, name: '定时任务' })).toBeVisible();
      await expect(page.getByText('还没有定时任务')).toBeVisible();
      await expect(page.getByRole('link', { name: '安装任务插件' })).toHaveAttribute('href', '/plugins?rail=scheduled');
      await expect(page.getByTestId('scheduled-job-row')).toHaveCount(0);
    }
    if (url === '/channels/checkins') {
      const row = page.getByRole('link', { name: 'fixture-provider · fixture-account' });
      await expect(row.locator('..')).toContainText('不支持签到');
      await expect(row.locator('..')).toContainText('未配置');
    }
    await page.goBack();
    await expect(page.getByTestId('plugin-overview-page')).toBeVisible();
  }
  expect(unexpected).toEqual([]);
});

test('customer direct links to plugin management never load private plugin data', async ({ page }) => {
  await loginAsUser(page);
  const privateRequests: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/plugins/') || path.startsWith('/api/task-')) privateRequests.push(path);
  });
  for (const path of ['/plugin-center', '/plugin-installations', '/magpie-plugins', '/plugin-tasks', '/channels?tab=provider-accounts',
    '/channels?tab=plugin-accounts', '/routing?tab=plugins', '/channels/checkins?account=fixture-account']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: '无权访问' })).toBeVisible();
  }
  expect(privateRequests).toEqual([]);
});

test('Magpie is a source filter in the same admin installation workspace', async ({ page }) => {
  await loginAsAdmin(page);
  const state = emptyPluginState();
  state.magpieCatalog = {
    ...emptyMagpieCatalog(),
    counts: { total: 2, official: 1, recommended: 0, community: 1, installable: 0 },
    entries: [
      {
        id: 'weather', name: 'weather', label: 'Weather Tools', version: '1.2.0',
        providers: ['weather-api'], source: 'magpie-official', selector: 'official/weather',
        publisher: 'official', tier: 'official', kind: 'provider', installable: false,
        unavailable_reason: null, repository: 'owner/weather', repository_url: 'https://github.com/owner/weather',
        stars: 42, downloads: 1200, summary: { zh: '天气工具', en: 'Weather tools' }, icon_url: null,
        blocked_reason: 'script_host_unavailable', aigx_install_supported: false,
      },
      {
        id: 'third', name: 'third', label: 'Third Party', version: '0.2.0',
        providers: [], source: 'magpie-community', selector: null,
        publisher: 'third-party', tier: 'community', kind: 'provider', installable: true,
        unavailable_reason: null, repository: null, repository_url: null,
        stars: 1, downloads: 0, summary: { en: 'Third party plugin' }, icon_url: null,
        blocked_reason: null, aigx_install_supported: false,
      },
    ],
  };
  await installPluginMock(page, state);
  const writes: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/plugins/') && request.method() !== 'GET')
      writes.push(request.method());
  });
  await page.goto('/magpie-plugins');
  await expect(page).toHaveURL(/\/plugin-installations\?ecosystem=magpie$/);
  await expect(page.getByRole('heading', { level: 1, name: '插件安装管理' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Magpie', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Weather Tools' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Third Party' })).toBeVisible();
  await page.getByRole('button', { name: 'Weather Tools' }).click();
  const dialog = page.getByRole('dialog', { name: 'Weather Tools' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: '安装并运行' })).toBeDisabled();
  await expect(dialog).toContainText('AIGX 当前未启用 Magpie 脚本宿主，目录可浏览/筛选，安装运行待宿主接入。');
  await expect(dialog).toContainText('weather-api');
  await dialog.getByRole('button', { name: '关闭' }).click();
  await page.getByRole('button', { name: 'Agent2API', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Weather Tools' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '插件源', exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});
