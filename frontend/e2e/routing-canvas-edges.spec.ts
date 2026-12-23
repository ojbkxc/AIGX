import { test, expect, loginAsAdmin } from './fixtures';

const channel = (id: string, name: string, channelType: string, over: Record<string, unknown> = {}) => ({
  id, name, channel_type: channelType, status: 'enabled', priority: 1, weight: 1,
  models: [], ...over,
});

test('路由画布按真实账号组与可见区域连线，正式流量不会被误判为路由命中', async ({ page }, info) => {
  const narrow = info.project.name === 'mobile';
  await page.setViewportSize({ width: narrow ? 390 : 1600, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await loginAsAdmin(page);
  await page.route('**/api/routing', route => route.fulfill({ json: {
    revision: 'r1', strategy: 'weighted', sticky: 'auto', enabled: true,
    profiles: { global: { default_group: 'g1' }, models: {}, groups: [
      { id: 'g1', name: '测试路由组', model: '', members: [] },
    ] },
  } }));
  await page.route('**/api/channels', route => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ json: { success: true, total: 3, page: 1, page_size: 0, data: [
      channel('alpha', 'alpha-channel', 'openai_compatible', { models: ['model-alpha'] }),
      channel('beta', 'beta-channel', 'anthropic', { models: ['model-beta'], priority: 2 }),
      channel('beta-off', 'beta-disabled', 'anthropic', { models: ['model-beta'], priority: 3, status: 'disabled' }),
    ] } });
  });
  await page.route('**/api/models/manage', route => route.fulfill({ json: {
    success: true,
    truncated: false,
    data: {
      models: [
        { id: 'm-alpha', name: 'model-alpha', enabled: true, aliases: ['model-alpha'], sources: [{ kind: 'channel', channel_id: 'alpha' }] },
        { id: 'm-beta', name: 'model-beta', enabled: true, aliases: ['model-beta'], sources: [{ kind: 'channel', channel_id: 'beta' }, { kind: 'channel', channel_id: 'beta-off' }] },
      ],
    },
  } }));
  await page.route('**/api/logs/inflight', route => route.fulfill({ json: {
    success: true, total: 2, data: [
      { id: 'one', source: 'data_plane', model: 'model-alpha' },
      { id: 'two', source: 'admin_chat_test', model: 'model-alpha' },
    ],
  } }));
  await page.goto('/routing');
  const graph = page.locator('.routing-canvas-edges');
  const branches = graph.locator('[data-edge-kind=branch]');
  await expect(page.getByText('对话请求在途：1（当前实例）')).toBeVisible();
  await expect(graph.locator('.is-running')).toHaveCount(0);
  if (narrow) {
    await expect(graph).toBeHidden();
    await expect(page.locator('[data-route-node="openai_compatible"]')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    return;
  }
  await expect(branches).toHaveCount(2);
  await expect(graph.locator('.routing-canvas-origin')).toHaveCount(1);
  const filter = page.getByRole('combobox', { name: '筛选模型别名', exact: true });
  await filter.focus();
  await filter.press('End');
  await expect(filter).toHaveValue('model-beta');
  await expect(branches).toHaveCount(1);
  // 连线终点 = 目标账号组卡左缘、卡头中线。
  await expect.poll(() => page.evaluate(() => {
    const circle = document.querySelector('[data-edge-kind=branch] circle')!.getBoundingClientRect();
    const node = document.querySelector('[data-route-node="anthropic"]')!;
    const header = node.querySelector('header')!.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    return Math.max(Math.abs(circle.x + circle.width / 2 - box.x),
      Math.abs((circle.y + circle.height / 2) - (header.y + header.height / 2)));
  })).toBeLessThan(2);
  // Supply attribution explicitly to exercise only the renderer (the live API above cannot).
  const target = page.locator('[data-route-node="anthropic"]');
  await target.evaluate(el => el.setAttribute('data-route-running', ''));
  const running = branches.locator('path');
  await expect(running).toHaveCSS('stroke-dasharray', '5px, 4px');
  await expect(running).toHaveCSS('animation-name', 'none');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect(running).toHaveCSS('animation-name', 'routing-config-flow');
  await target.evaluate(el => el.removeAttribute('data-route-running'));
  await expect(graph.locator('.is-running')).toHaveCount(0);
  await page.locator('[data-route-scroll]').evaluate((el) => { el.style.maxHeight = '42px'; });
  await expect(branches).toHaveCount(0);
  await expect(graph.locator('.routing-canvas-origin')).toHaveCount(0);
  await page.locator('[data-route-scroll]').evaluate((el) => {
    const node = el.querySelector('[data-route-node="anthropic"]')!;
    const offset = node.getBoundingClientRect().top - el.getBoundingClientRect().top;
    el.scrollTop += offset - 4;
  });
  await expect(branches).toHaveCount(1);
  await page.setViewportSize({ width: 740, height: 900 });
  await expect(graph).toBeHidden();
});
