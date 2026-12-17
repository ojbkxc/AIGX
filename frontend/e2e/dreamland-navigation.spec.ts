import { test, expect, loginAsAdmin, ACTIVE_KEY } from './fixtures';

test('角色对话留在梦境，不修改普通聊天的活动会话', async ({ page, pageErrors }) => {
  await loginAsAdmin(page);
  await page.addInitScript((key) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, 'ordinary-chat');
  }, ACTIVE_KEY);
  await page.route('**/api/dreamland/characters', async (route) => {
    await route.fulfill({
      json: {
        success: true,
        data: [
          { id: 'sample-tutor', name: '梦境导航角色', firstMessage: '只在梦境继续这段对话。' },
          { id: 'sample-warm-night', name: '左列角色' },
          { id: 'new-role', name: '新增角色' },
        ],
      },
    });
  });

  const fullPortraits: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/dreamland/artwork/') && path.endsWith('.webp') && !path.endsWith('-preview.webp')) {
      fullPortraits.push(path);
    }
  });
  await page.goto('/dreamland');
  const portrait = page.getByRole('button', { name: '预览角色：梦境导航角色' });
  await expect(portrait.locator('img')).toHaveAttribute('src', '/dreamland/artwork/lin-zhixia-preview.webp');
  await expect(portrait.locator('img')).not.toHaveAttribute('srcset', /.+/);
  await expect.poll(() => portrait.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  const left = await page.getByRole('button', { name: '预览角色：左列角色' }).boundingBox();
  const right = await portrait.boundingBox();
  expect(left && right).toBeTruthy();
  if ((page.viewportSize()?.width ?? 0) > 640) expect(left!.x).toBeLessThan(right!.x);
  else expect(left!.x).toBe(right!.x);
  await expect(page.locator('.dreamland-grid')).toContainText('新增角色');
  expect(fullPortraits).toEqual([]);
  await portrait.click();
  const preview = page.getByRole('dialog', { name: '梦境导航角色' });
  await expect(preview).toBeVisible();
  await expect(preview.locator('img')).toHaveAttribute('src', '/dreamland/artwork/lin-zhixia.webp');
  await expect.poll(() => fullPortraits).toEqual(['/dreamland/artwork/lin-zhixia.webp']);
  await expect(preview.getByText('只在梦境继续这段对话。')).toBeVisible();
  await expect(page).toHaveURL(/\/dreamland$/);
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  await expect(portrait).toBeFocused();
  await portrait.press('Enter');
  await preview.getByRole('button', { name: '开始对话', exact: true }).click();
  await expect(page).toHaveURL(/\/dreamland\/conversation\/[^/]+$/);
  await expect(page.getByRole('heading', { name: '梦境导航角色' })).toBeVisible();
  await expect(page.locator('.asst-flow')).toContainText('只在梦境继续这段对话。');
  await expect(page.locator('.asst-layout > .asst-side')).toHaveCount(0);
  expect(await page.evaluate((key) => localStorage.getItem(key), ACTIVE_KEY)).toBe('ordinary-chat');

  await page.reload();
  await expect(page.locator('.asst-flow')).toContainText('只在梦境继续这段对话。');
  await page.getByRole('link', { name: '返回 · 心动梦境' }).click();
  await expect(page).toHaveURL(/\/dreamland$/);
  const returnedCard = page.getByRole('article').filter({ has: page.getByRole('heading', { name: '梦境导航角色' }) });
  await expect(returnedCard.getByRole('button', { name: '开始对话', exact: true })).toBeVisible();
  expect(pageErrors, pageErrors.join('\n')).toEqual([]);
});

test('角色卡仅首排男左女右，后续按原序填满', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await loginAsAdmin(page);
  const ids = [
    'sample-swordswoman', 'sample-restorer', 'sample-tea-house', 'sample-architect',
    'sample-android', 'sample-detective', 'sample-elf-archivist', 'sample-rival',
    'sample-tutor', 'sample-warm-night', 'custom-a', 'custom-b',
  ];
  await page.route('**/api/dreamland/characters', (route) => route.fulfill({
    json: { success: true, data: ids.map((id) => ({ id, name: id })) },
  }));
  await page.goto('/dreamland');
  const cards = page.locator('.dreamland-grid article');
  await expect(cards).toHaveCount(ids.length);

  const readRows = () => cards.evaluateAll((nodes) => {
    const rows = new Map<number, string[]>();
    for (const node of nodes) {
      const top = Math.round(node.getBoundingClientRect().top);
      const names = rows.get(top) ?? [];
      names.push(node.querySelector('h3')?.textContent ?? '');
      rows.set(top, names);
    }
    return Array.from(rows.values());
  });
  await expect.poll(readRows).toEqual([
    ['sample-warm-night', 'sample-rival', 'sample-tutor', 'sample-elf-archivist'],
    ['sample-swordswoman', 'sample-restorer', 'sample-tea-house', 'sample-architect'],
    ['sample-android', 'sample-detective', 'custom-a', 'custom-b'],
  ]);
  await page.setViewportSize({ width: 850, height: 900 });
  await expect.poll(readRows).toEqual([
    ['sample-warm-night', 'sample-tutor'],
    ['sample-swordswoman', 'sample-restorer'],
    ['sample-tea-house', 'sample-architect'],
    ['sample-android', 'sample-detective'],
    ['sample-elf-archivist', 'sample-rival'],
    ['custom-a', 'custom-b'],
  ]);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(readRows).toEqual(ids.map((id) => [id]));
});

test('手机角色预览保留自定义图与减少动效设置', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await loginAsAdmin(page);
  await page.route('**/api/dreamland/characters', async (route) => {
    await route.fulfill({
      json: {
        success: true,
        data: [{ id: 'sample-tutor', name: '自定义头像', avatar: '/dreamland/portraits/a-tang.webp', firstMessage: '晚上好。' }],
      },
    });
  });
  await page.goto('/dreamland');
  const portrait = page.getByRole('button', { name: '预览角色：自定义头像' });
  await expect(portrait.locator('img')).toHaveAttribute('src', '/dreamland/portraits/a-tang.webp');
  await portrait.click();
  const preview = page.getByRole('dialog', { name: '自定义头像' });
  await expect(preview).toBeVisible();
  await expect(preview.locator('img')).toHaveCSS('animation-name', 'none');
  await expect(preview.getByRole('button', { name: '开始对话', exact: true })).toBeInViewport();
  await expect(page).toHaveURL(/\/dreamland$/);
});

test('梦境主操作始终可见，低频操作可收起且支持键盘', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/dreamland');
  const actions = page.locator('.dreamland-header-actions');
  const more = actions.locator('summary');
  const persona = actions.getByText('我的人设', { exact: true });
  await expect(actions.getByRole('button', { name: '最近对话' })).toBeVisible();
  await expect(actions.getByRole('button', { name: '新建角色' })).toBeHidden();
  await expect(more).toHaveText('角色管理');
  await expect(persona).toBeHidden();
  await more.focus();
  await more.press('Enter');
  await expect(persona).toBeVisible();
  await expect(actions.getByRole('button', { name: '新建角色' })).toBeVisible();
  await expect(actions.getByRole('button', { name: '导入角色卡' })).toBeVisible();
  await persona.focus();
  await persona.press('Escape');
  await expect(persona).toBeHidden();
  await expect(more).toBeFocused();
});

test('最近对话只在点击后加载，可直接返回已有梦境会话', async ({ page }) => {
  await loginAsAdmin(page);
  let reads = 0;
  await page.route('**/api/chat/sessions', (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    reads += 1;
    return route.fulfill({ json: { success: true, data: [
      { id: 'normal', title: '普通对话' },
      { id: 'dream-history', title: '未完的故事', dreamland_character_ids: ['sample-tutor'] },
    ] } });
  });
  await page.goto('/dreamland');
  const history = page.getByRole('button', { name: '最近对话' });
  await expect(history).toBeVisible();
  expect(reads).toBe(0);
  await history.click();
  const dialog = page.getByRole('dialog', { name: '最近对话' });
  const session = dialog.getByRole('link', { name: '未完的故事' });
  await expect(session).toHaveAttribute('href', '/dreamland/conversation/dream-history');
  await expect(dialog.getByText('普通对话')).toHaveCount(0);
  expect(reads).toBe(1);
  await session.click();
  await expect(page).toHaveURL(/\/dreamland\/conversation\/dream-history$/);
});

test('组队按钮未选时半透明、选中清楚，手机保留触控面积', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await loginAsAdmin(page);
  await page.goto('/dreamland');
  const pick = page.getByRole('button', { name: /^群聊角色：/ }).first();
  await expect(pick).toBeVisible();
  const surface = () => pick.evaluate((button) => getComputedStyle(button, '::before').backgroundColor);
  await expect(pick).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(surface).toBe('rgba(17, 24, 39, 0.58)');
  const mobile = (page.viewportSize()?.width ?? 0) <= 640;
  const box = await pick.boundingBox();
  expect(box?.width).toBe(mobile ? 44 : 36);
  if (mobile) {
    for (const name of ['最近对话', '开始对话', '收藏']) {
      const button = page.getByRole('button', { name, exact: true }).first();
      expect((await button.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    }
  }

  await pick.press('Space');
  await expect(pick).toHaveAttribute('aria-pressed', 'true');
  await expect(pick).toHaveAttribute('title', '移出群聊');
  await expect.poll(surface).toBe('rgb(255, 255, 255)');
  await expect(pick).toBeFocused();
  await expect(pick).toHaveCSS('outline-width', '2px');
  await expect(page.getByRole('button', { name: '组队开聊' })).toBeDisabled();
  await pick.press('Space');
  await expect(pick).toHaveAttribute('aria-pressed', 'false');
});

test('建群聊失败保留已选角色，原地重试成功', async ({ page }) => {
  await loginAsAdmin(page);
  let attempts = 0;
  await page.route('**/api/chat/sessions', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    attempts += 1;
    return attempts === 1
      ? route.fulfill({ status: 503, json: { success: false, error: 'fixture unavailable' } })
      : route.fallback();
  });
  await page.goto('/dreamland');
  const picks = page.getByRole('button', { name: /^群聊角色：/ });
  await picks.nth(0).click();
  await picks.nth(1).click();
  const start = page.getByRole('button', { name: '组队开聊' });
  await start.click();
  await expect(page.getByText('会话创建失败，请稍后重试')).toBeVisible();
  await expect(page.getByText('已选 2 位角色')).toBeVisible();
  await expect(start).toBeEnabled();
  await start.click();
  await expect(page).toHaveURL(/\/dreamland\/conversation\/[^/]+$/);
  expect(attempts).toBe(2);
});

test('换设备缺少角色时保留草稿，只有用户同意才不带角色发送', async ({ page }) => {
  await loginAsAdmin(page);
  await page.addInitScript(() => {
    localStorage.setItem('aigx_chat_assistant_cfg', JSON.stringify({
      model: 'mock-model', systemPromptEnabled: true, systemPrompt: '不应发送的全局测试角色',
    }));
    localStorage.removeItem('aigx_dreamland_session:cast-fixture');
  });
  await page.route('**/api/chat/sessions/cast-fixture', (route) => route.fulfill({ json: {
    success: true, data: { session: {
      id: 'cast-fixture', title: '跨设备梦境回归', model: 'mock-model',
      user_id: 'owner-fixture', dreamland_character_ids: ['unavailable-character'],
    }, messages: [] },
  } }));
  await page.route('**/api/dreamland/characters', (route) => route.fulfill({ json: { success: true, data: [] } }));
  let sent: Record<string, unknown> | undefined;
  await page.route('**/api/channels/chat_test', (route) => {
    if (!route.request().postDataJSON().stream) return route.fulfill({ json: { success: true, data: {} } });
    sent = route.request().postDataJSON();
    return route.fulfill({ contentType: 'text/event-stream', body: 'data: [DONE]\n\n' });
  });
  await page.goto('/dreamland/conversation/cast-fixture');
  await expect(page.getByText(/无法确认这个会话的原角色/)).toBeVisible();
  const draft = page.locator('.asst-composer textarea');
  await draft.fill('待发送测试草稿');
  const send = page.getByRole('button', { name: '发送', exact: true });
  await expect(send).toBeDisabled();
  await expect(draft).toHaveValue('待发送测试草稿');
  expect(sent).toBeUndefined();
  await page.getByRole('button', { name: '不带角色继续聊天' }).click();
  await send.click();
  await expect.poll(() => sent?.message).toBe('待发送测试草稿');
  expect(sent?.system_prompt).toBeUndefined();
});

test('角色卡只露出主要操作，键盘可展开和退出管理菜单', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/dreamland');
  const card = page.locator('.dreamland-card').first();
  const start = card.getByRole('button', { name: '开始对话', exact: true });
  const more = card.getByRole('button', { name: '更多操作', exact: true });
  const edit = card.getByRole('button', { name: '编辑', exact: true });
  await expect(start).toBeVisible();
  await expect(edit).toHaveCount(0);
  await more.press('Enter');
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  await expect(edit).toBeVisible();
  await edit.press('Escape');
  await expect(edit).toHaveCount(0);
  await expect(more).toBeFocused();
  if ((page.viewportSize()?.width ?? 0) <= 640) {
    expect((await more.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
});
