import { test, expect, loginAsAdmin } from './fixtures';

/** 渠道桩（右列「账号组」= 渠道按 channel_type 分组；路由页不写渠道/路由）。 */
const channel = (id: string, name: string, channelType: string, over: Record<string, unknown> = {}) => ({
  id, name, channel_type: channelType, status: 'enabled', priority: 1, weight: 1,
  models: [], ...over,
});

test.describe('路由工作台', () => {
  test('桌面左边选范围、中间显示当前编辑器、右列账号组常驻，次要工具默认折叠', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 950 });
    await loginAsAdmin(page);
    await page.goto('/routing');
    const rail = page.getByRole('navigation', { name: '路由分区' });
    const editor = page.getByRole('tabpanel', { name: '路由配置' });
    await expect(editor.getByRole('heading', { name: '全局默认', exact: true })).toBeVisible();
    // 关系图（右列账号组）默认显示：图例三句取自 RoutingCanvasLayout。
    await expect(editor.getByText('实线：配置中参与，不代表实时命中')).toBeVisible();
    await expect(editor.getByText('连线只展示已配置或正在编辑的成员。')).toBeVisible();
    const config = editor.locator('.routing-config-column');
    const railBox = await rail.boundingBox();
    const configBox = await config.boundingBox();
    expect(railBox).not.toBeNull();
    expect(configBox).not.toBeNull();
    expect(configBox!.x).toBeGreaterThanOrEqual(railBox!.x + railBox!.width);
    // 主操作是「保存路由」；档案工具 / 基础策略 / 候选预演默认折叠。
    await expect(editor.getByRole('button', { name: '保存路由' })).toBeVisible();
    await expect(editor.getByRole('button', { name: '复制 JSON' })).toBeHidden();
    await editor.getByText('档案工具', { exact: true }).click();
    await expect(editor.getByRole('button', { name: '复制 JSON' })).toBeVisible();
    const base = editor.locator('.rt-workspace-base');
    expect(await base.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
    const forecast = editor.getByRole('region', { name: '已保存配置的候选预演' });
    await expect(forecast.getByRole('textbox', { name: /输入模型名/ })).toBeHidden();
  });

  test('明暗主题都可以在窄屏手动预演，结果不声称保证选中', async ({ page }, info) => {
    const width = info.project.name === 'mobile' ? 390 : 1440;
    const theme = info.project.name === 'mobile' ? 'dark' : 'light';
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme: theme });
    await loginAsAdmin(page);
    let requests = 0;
    await page.route('**/api/routing/queue?*', async (route) => {
      requests += 1;
      expect(new URL(route.request().url()).searchParams.get('model')).toBe('example/model');
      await route.fulfill({ json: {
        strategy: 'round_robin', sticky: 'off', appliedLayers: ['global'],
        ordered: [{ id: 'ch-one', provider: 'example', name: '示例渠道', state: 'ready' }],
        blocked: [],
      } });
    });
    await page.goto('/routing');
    const forecast = page.getByRole('region', { name: '已保存配置的候选预演' });
    // 预演区块默认折叠：展开后才读取/预演，且先告知只读与不保证实际结果。
    await forecast.locator('summary').click();
    await expect(forecast.getByText(/不包含草稿、不发送上游请求/)).toBeVisible();
    await expect(forecast.getByText(/也不保证下次实际结果/)).toBeVisible();
    expect(requests).toBe(0);
    const model = forecast.getByRole('textbox', { name: /输入模型名/ });
    await model.fill('example/model');
    await model.press('Enter');
    await expect(forecast.getByText('示例渠道', { exact: true })).toBeVisible();
    expect(requests).toBe(1);
    await expect(forecast.getByText(/也不保证下次实际结果/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await model.fill('other');
    await expect(forecast.getByText('示例渠道', { exact: true })).toBeHidden();
  });

  test('手机收起选范围菜单后仍可编辑，键盘能在配置和只读回放间切换', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginAsAdmin(page);
    await page.goto('/routing');
    const rail = page.getByRole('navigation', { name: '路由分区' });
    const editor = page.getByRole('tabpanel', { name: '路由配置' });
    await rail.getByRole('button', { name: '展开路由菜单' }).click();
    await expect(rail.getByRole('button', { name: '全局默认' })).toBeVisible();
    await rail.getByRole('button', { name: '收起路由菜单' }).click();
    await expect(rail.getByRole('button', { name: '展开路由菜单' })).toBeVisible();
    await expect(rail.getByRole('button', { name: '全局默认' })).toBeHidden();
    await expect(page.getByRole('heading', { name: '全局默认', exact: true })).toBeVisible();

    const config = page.getByRole('tab', { name: '路由配置' });
    await config.focus();
    await config.press('ArrowRight');
    await expect(page.getByRole('tab', { name: '请求回放' })).toBeFocused();
    await expect(page.getByText('回放只读，不影响当前配置。')).toBeVisible();
    await expect(editor).toBeHidden();
    await page.getByRole('tab', { name: '请求回放' }).press('Home');
    await expect(config).toBeFocused();
    await expect(editor.getByRole('heading', { name: '全局默认', exact: true })).toBeVisible();
  });
});

test('账号组模型筛选支持键盘操作、只筛右列且不写路由', async ({ page }, info) => {
  const width = info.project.name === 'mobile' ? 390 : 1440;
  await page.setViewportSize({ width, height: 844 });
  await loginAsAdmin(page);
  const writes: string[] = [];
  const forecasts: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/routing/queue') forecasts.push(request.url());
    if (/\/api\/routing(\/|$)/.test(path) && !['GET', 'HEAD'].includes(request.method())) writes.push(request.url());
  });
  await page.route('**/api/routing', route => route.fulfill({ json: {
    revision: 'r1', strategy: 'weighted', sticky: 'auto', enabled: true,
    profiles: { global: { default_group: 'first' }, models: {}, groups: [] },
  } }));
  await page.route('**/api/channels', route => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ json: { success: true, total: 3, page: 1, page_size: 0, data: [
      channel('ch-a', 'alpha-channel', 'openai_compatible', { models: ['model-alpha'] }),
      channel('ch-b', 'beta-channel', 'anthropic', { models: ['model-beta'], priority: 2 }),
      channel('ch-c', 'beta-two', 'anthropic', { models: ['model-beta'], priority: 3, status: 'disabled' }),
    ] } });
  });
  await page.route('**/api/models/manage', route => route.fulfill({ json: {
    success: true,
    truncated: false,
    data: {
      models: [
        { id: 'm-alpha', name: 'model-alpha', enabled: true, aliases: ['model-alpha'], sources: [{ kind: 'channel', channel_id: 'ch-a' }] },
        { id: 'm-beta', name: 'model-beta', enabled: true, aliases: ['model-beta'], sources: [{ kind: 'channel', channel_id: 'ch-b' }, { kind: 'channel', channel_id: 'ch-c' }] },
      ],
    },
  } }));
  await page.goto('/routing');
  const groups = page.locator('.routing-groups-column');
  await expect(groups.locator('[data-route-node]')).toHaveCount(2);
  const select = page.getByRole('combobox', { name: '筛选模型别名', exact: true });
  await expect(select).toBeVisible();
  // 关系图可折叠：隐藏时账号组列不渲染、模型筛选随之消失；再显示回来。
  await page.getByRole('button', { name: '路由关系图' }).click();
  await expect(select).toHaveCount(0);
  await page.getByRole('button', { name: '路由关系图' }).click();
  await expect(select).toBeVisible();
  await select.focus();
  await select.press('End');
  await expect(select).toHaveValue('model-beta');
  await expect(select).toBeFocused();
  await expect(groups.locator('[data-route-node]')).toHaveCount(1);
  await expect(groups.locator('[data-route-node="anthropic"]')).toBeVisible();
  await expect(groups.locator('[data-route-node="openai_compatible"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存路由' })).toBeDisabled();
  expect(forecasts).toEqual([]);
  expect(writes).toEqual([]);
  await select.press('Home');
  await expect(select).toHaveValue('');
  await expect(groups.locator('[data-route-node]')).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  expect(writes).toEqual([]);
});

test('账号组卡支持折叠、加入参与名单草稿与查看顺序调整，不会自动保存', async ({ page }) => {
  await loginAsAdmin(page);
  const writes: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if ((/\/api\/routing(\/|$)/.test(path) || /\/api\/channels\//.test(path))
      && !['GET', 'HEAD'].includes(request.method())) writes.push(request.method() + ' ' + path);
  });
  await page.route('**/api/routing', route => route.fulfill({ json: {
    revision: 'r1', strategy: 'weighted', sticky: 'auto', enabled: true,
    profiles: { global: {}, models: {}, groups: [] },
  } }));
  await page.route('**/api/channels', route => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ json: { success: true, total: 3, page: 1, page_size: 0, data: [
      channel('a1', 'alpha', 'openai_compatible', { models: ['alpha'] }),
      channel('a2', 'alpha-two', 'openai_compatible', { models: ['alpha'], priority: 2 }),
      channel('b1', 'beta', 'anthropic', { models: ['beta'], priority: 3, status: 'disabled' }),
    ] } });
  });
  await page.goto('/routing');
  const graph = page.locator('.routing-groups-column');
  const one = graph.locator('[data-route-node="openai_compatible"]');
  const toggle = one.locator('button.rt-provider-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(one.locator('[data-route-account]')).toHaveCount(2);
  await expect(one.locator('[data-route-account]').first()).toBeVisible();
  // 折叠时渠道行仍在 DOM 但不可见，再展开恢复。
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(one.locator('[data-route-account]').first()).toBeHidden();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(one.locator('[data-route-account="a1"]')).toContainText('alpha');
  await expect(one.locator('[data-route-account="a2"]')).toContainText('alpha-two');
  await expect(one).toHaveAttribute('data-route-connected', '');
  await graph.getByRole('checkbox', { name: '显示已停用供应渠道' }).check();
  expect(await graph.locator('[data-route-node="anthropic"]').getAttribute('data-route-connected')).toBeNull();

  // 加入本路由名单：只写档案草稿（保存按钮变可用），不落盘。
  await one.getByRole('button', { name: '账号组操作' }).click();
  await one.getByRole('menuitem', { name: '加入本路由名单' }).click();
  await expect(page.getByText(/加入本层参与名单草稿/)).toBeVisible();
  const save = page.getByRole('button', { name: /检查后保存|保存路由/ });
  await expect(save).toBeEnabled();
  expect(writes).toEqual([]);

  // 查看顺序调整只改列表排序，不改渠道优先级、不写路由。
  const two = graph.locator('[data-route-node="anthropic"]');
  await two.getByRole('button', { name: '账号组操作' }).click();
  await two.getByRole('menuitem', { name: '上移查看顺序' }).click();
  await expect(graph.locator('[data-route-node]').first()).toHaveAttribute('data-route-node', 'anthropic');
  expect(writes).toEqual([]);

  // 撤销修改丢弃草稿；全程零写入。
  await page.getByRole('button', { name: '撤销修改' }).click();
  await expect(page.locator('.routing-draft-state')).toHaveText('已保存');
  await expect(save).toBeDisabled();
  expect(writes).toEqual([]);
});

test('全局错误处理入口打开现有的失败保护，不写路由设置', async ({ page }) => {
  await loginAsAdmin(page);
  const writes: string[] = [];
  page.on('request', (request) => {
    if (/\/api\/(routing|limits)(\/|$)/.test(new URL(request.url()).pathname) && request.method() !== 'GET') {
      writes.push(request.method());
    }
  });
  await page.goto('/routing');
  const rail = page.getByRole('navigation', { name: '路由分区' });
  const railToggle = rail.locator('.rt-rail-toggle');
  await expect(railToggle).toBeVisible();
  if (await railToggle.getAttribute('aria-expanded') === 'false') await railToggle.click();
  await rail.getByRole('button', { name: '错误处理', exact: true }).click();
  const protections = page.getByRole('tab', { name: '失败保护', exact: true });
  await expect(protections).toBeVisible();
  await protections.click();
  await expect(page.getByText('失败退避', { exact: true }).first()).toBeVisible();
  expect(writes).toEqual([]);
});
