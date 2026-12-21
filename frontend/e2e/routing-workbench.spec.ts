import { test, expect, loginAsAdmin } from './fixtures';

test.describe('路由工作台', () => {
  test('桌面左边选范围、右边先显示当前编辑器，次要工具默认折叠', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 950 });
    await loginAsAdmin(page);
    await page.goto('/routing');
    const rail = page.getByRole('navigation', { name: '路由分区' });
    const editor = page.getByRole('region', { name: '分层档案' });
    await expect(editor.getByRole('heading', { name: '全局默认', exact: true })).toBeVisible();
    await expect(editor.getByText('关系图展示路由组和模型成员，不代表真实请求路径。')).toBeVisible();
    const railBox = await rail.boundingBox();
    const editorBox = await editor.boundingBox();
    expect(railBox).not.toBeNull();
    expect(editorBox).not.toBeNull();
    expect(editorBox!.x).toBeGreaterThanOrEqual(railBox!.x + railBox!.width);
    await expect(editor.getByRole('button', { name: '保存档案' })).toBeVisible();
    await expect(editor.getByRole('button', { name: '复制 JSON' })).toBeHidden();
    await editor.getByText('档案工具', { exact: true }).click();
    await expect(editor.getByRole('button', { name: '复制 JSON' })).toBeVisible();
    await expect(page.locator('.rt-workspace-base')).not.toHaveAttribute('open', '');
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
    await expect(forecast.getByText(/不包含草稿、不发送上游请求/)).toBeVisible();
    expect(requests).toBe(0);
    const model = forecast.getByRole('textbox', { name: /输入模型名/ });
    await model.fill('example/model');
    await model.press('Enter');
    await expect(forecast.getByText('示例渠道', { exact: true })).toBeVisible();
    expect(requests).toBe(1);
    await expect(forecast.getByText(/静态排序为准/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await model.fill('other');
    await expect(forecast.getByText('示例渠道', { exact: true })).toBeHidden();
  });

  test('手机收起选范围菜单后仍可编辑，键盘能在配置和只读回放间切换', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginAsAdmin(page);
    await page.goto('/routing');
    const rail = page.getByRole('navigation', { name: '路由分区' });
    const editor = page.getByRole('region', { name: '分层档案' });
    await rail.getByRole('button', { name: '展开路由菜单' }).click();
    await expect(rail.getByRole('button', { name: '全局默认' })).toBeVisible();
    await rail.getByRole('button', { name: '收起路由菜单' }).click();
    await expect(rail.getByRole('button', { name: '展开路由菜单' })).toBeVisible();
    await expect(rail.getByRole('button', { name: '全局默认' })).toBeHidden();
    await expect(editor.getByRole('heading', { name: '全局默认', exact: true })).toBeVisible();

    const config = page.getByRole('tab', { name: '路由配置' });
    await config.focus();
    await config.press('ArrowRight');
    await expect(page.getByRole('tab', { name: '请求回放' })).toBeFocused();
    await expect(page.getByText('回放只读，不影响当前配置。')).toBeVisible();
    await expect(editor).toBeHidden();
    await page.getByRole('tab', { name: '请求回放' }).press('Home');
    await expect(config).toBeFocused();
    await expect(editor).toBeVisible();
  });
});

test('关系图模型筛选保留真实成员槽位，键盘可操作且不写路由', async ({ page }, info) => {
  const width = info.project.name === 'mobile' ? 390 : 1440;
  await page.setViewportSize({ width, height: 844 });
  await loginAsAdmin(page);
  const writes: string[] = [];
  const forecasts: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/routing/queue') forecasts.push(request.url());
    if (/\/api\/routing(\/|$)/.test(new URL(request.url()).pathname)
      && !['GET', 'HEAD'].includes(request.method())) writes.push(request.url());
  });
  await page.route('**/api/routing', route => route.fulfill({ json: {
    revision: 'r1', strategy: 'weighted', sticky: 'auto', enabled: true,
    profiles: {
      global: { default_group: 'first' }, models: {}, groups: [
        { id: 'first', name: '第一个组', model: '', members: [
          { provider: 'upstream-a', model: 'model-alpha', included: true },
          { provider: 'upstream-b', model: 'model-beta', included: true },
          { provider: 'upstream-c', model: 'model-beta', included: false },
        ] },
        { id: 'second', name: '第二个组', model: '', members: [
          { provider: 'upstream-c', model: 'model-alpha', included: true },
        ] },
      ],
    },
  } }));
  await page.goto('/routing');
  const select = page.getByRole('combobox', { name: '筛选模型', exact: true });
  await expect(select).toHaveCount(0);
  await page.getByRole('button', { name: '路由关系图' }).click();
  await expect(select).toBeVisible();
  const graph = page.locator('.routing-groups-column');
  await expect(graph.locator('[data-route-node]')).toHaveCount(2);
  await select.focus();
  await select.press('End');
  await expect(select).toHaveValue('model-beta');
  await expect(select).toBeFocused();
  await expect(graph.locator('[data-route-node]')).toHaveCount(1);
  await expect(graph.getByText('显示 2 个 · 1 个参与')).toBeVisible();
  await expect(graph.locator('[data-route-account="first:0"]')).toHaveCount(0);
  await expect(graph.locator('[data-route-account="first:1"]')).toHaveCount(1);
  await expect(graph.locator('[data-route-account="first:2"]')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '保存档案' })).toBeDisabled();
  await graph.getByRole('button', { name: '查看路由预演' }).click();
  const forecast = page.getByRole('region', { name: '已保存配置的候选预演' });
  const model = forecast.getByRole('textbox', { name: /输入模型名/ });
  await expect(model).toHaveValue('model-beta');
  await expect(model).toBeFocused();
  expect(forecasts).toEqual([]);
  await select.press('Home');
  await expect(select).toHaveValue('');
  await expect(graph.locator('[data-route-node]')).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  expect(writes).toEqual([]);
});

test('关系图成员卡支持折叠、草稿参与和排序，不会自动保存', async ({ page, isMobile }) => {
  await loginAsAdmin(page);
  const writes: string[] = [];
  page.on('request', request => {
    if (/\/api\/routing(\/|$)/.test(new URL(request.url()).pathname)
      && !['GET', 'HEAD'].includes(request.method())) writes.push(request.url());
  });
  await page.route('**/api/routing', route => route.fulfill({ json: {
    revision: 'r1', strategy: 'weighted', sticky: 'auto', enabled: true,
    profiles: { global: { default_group: 'g' }, models: {}, groups: [
      { id: 'g', name: '测试模型组', model: '', strategy: 'order', members: [
        { provider: 'one', model: 'alpha', included: true },
        { provider: 'two', model: 'excluded', included: false },
        { provider: 'three', model: 'beta', included: true },
      ] },
    ] },
  } }));
  await page.goto('/routing');
  await page.getByRole('button', { name: '路由关系图' }).click();
  const graph = page.locator('.routing-groups-column');
  const expand = graph.getByRole('button', { name: '测试模型组', exact: true });
  await expand.click();
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect(graph.locator('[data-route-account]')).toHaveCount(0);
  await expand.click();
  await expect(graph.locator('[data-route-account="g:0"]')).toContainText('alpha');
  const beta = graph.getByRole('button', { name: '调整 three · beta 的草稿顺序' });
  await beta.press('Alt+ArrowUp');
  await expect(graph.locator('[data-route-account="g:0"]')).toContainText('beta');
  await expect(graph.locator('[data-route-account="g:1"]')).toContainText('excluded');
  await expect(beta).toBeFocused();
  if (!isMobile) {
    await beta.scrollIntoViewIfNeeded();
    const box = (await beta.boundingBox())!;
    const target = (await graph.locator('[data-route-account="g:2"]').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(target.x + 4, target.y + target.height - 2, { steps: 12 });
    await expect(page.getByText('放到第 2 位')).toBeVisible();
    await page.mouse.up();
    await expect(graph.locator('[data-route-account="g:0"]')).toContainText('alpha');
  }
  await graph.getByRole('checkbox', { name: 'two · excluded 参与本组草稿' }).check();
  await expect(graph.getByText('显示 3 个 · 3 个参与')).toBeVisible();
  await expect(page.getByRole('button', { name: /检查后保存|保存档案/ })).toBeEnabled();
  await graph.getByRole('combobox', { name: '筛选模型' }).selectOption('beta');
  await expect(beta).toBeDisabled();
  expect(writes).toEqual([]);
});

test('全局保护入口打开现有的失败保护，不写路由设置', async ({ page }) => {
  await loginAsAdmin(page);
  const writes: string[] = [];
  page.on('request', (request) => {
    if (/\/api\/(routing|limits)(\/|$)/.test(new URL(request.url()).pathname) && request.method() !== 'GET') {
      writes.push(request.method());
    }
  });
  await page.goto('/routing');
  await page.getByRole('button', { name: '失败与限流规则', exact: true }).click();
  const protections = page.getByRole('tab', { name: '失败保护', exact: true });
  await expect(protections).toBeVisible();
  await protections.click();
  await expect(page.getByText('失败退避', { exact: true }).first()).toBeVisible();
  expect(writes).toEqual([]);
});

test('离开插件路由不携带旧账号草稿提示，浏览器后退恢复原别名链接', async ({ page }) => {
  await loginAsAdmin(page);
  const target = '/routing?tab=plugins&model=public-alias&channel=fixture-channel&from=settings';
  await page.goto(target);
  await page.getByRole('tab', { name: '路由配置', exact: true }).click();
  await expect(page).toHaveURL(current => current.pathname === '/routing' && current.search === '?from=settings');
  await page.goBack();
  await expect(page).toHaveURL(current => current.pathname + current.search === target);
  await expect(page.getByRole('button', { name: '插件路由', exact: true })).toHaveAttribute('aria-current', 'page');
});
