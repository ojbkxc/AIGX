import { expect, loginAsAdmin, newChatSession, test } from './fixtures';

test('模型对比跨搜索保留选择，切换货币后可以返回原列表', async ({ page }) => {
  await loginAsAdmin(page);
  const requests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/pricing/public')) requests.push(request.url());
  });
  await page.addInitScript(() => sessionStorage.setItem('mpg:view', 'table'));
  await page.goto('/pricing');
  const search = page.getByRole('textbox', { name: '搜索模型' });
  const models = page.locator('.mpg-table .mpg-model');
  await expect(models).toHaveCount(4);
  const count = requests.length;
  await page.getByRole('checkbox', { name: '对比 glm-4.7-flash' }).check();
  await search.fill('wb-coder');
  await page.getByRole('checkbox', { name: '对比 wb-coder' }).check();
  await page.getByRole('button', { name: /对比已选/ }).click();
  await expect(models).toHaveCount(2);
  await page.getByRole('combobox', { name: '货币' }).selectOption('USD');
  await expect(page.locator('.mpg-token-prices').first()).toContainText('$');
  await page.getByRole('button', { name: /返回列表/ }).click();
  await expect(search).toHaveValue('wb-coder');
  await expect(models).toHaveCount(1);
  await page.getByRole('button', { name: '清空选择' }).click();
  await page.getByRole('button', { name: '清除搜索与筛选' }).click();
  await expect(models).toHaveCount(4);
  expect(requests).toHaveLength(count);
});

test('登录方式支持键盘切换，重置密码弹窗能返回原表单', async ({ page }) => {
  await page.goto('/login');
  const passwordTab = page.locator('#login-tab-password');
  const codeTab = page.locator('#login-tab-code');
  await passwordTab.press('ArrowRight');
  await expect(codeTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#login-code')).toBeVisible();
  await codeTab.press('Home');
  await expect(passwordTab).toHaveAttribute('aria-selected', 'true');
  await page.locator('.login-forgot-btn').click();
  await expect(page.locator('#forgot-email')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#forgot-email')).not.toBeVisible();
  await expect(page.locator('#password')).toBeVisible();
});

test('登录页在桌面和手机都居中，第三方入口为一排圆形图标，支持明暗主题', async ({ page, isMobile }) => {
  await page.addInitScript(() => localStorage.setItem('theme', 'light'));
  await page.route('**/api/auth/oauth/providers', (route) =>
    route.fulfill({ json: {
      success: true,
      data: { google: { enabled: true }, github: { enabled: true }, linuxdo: { enabled: true } },
    } }),
  );
  // desktop project 的 devices['Desktop Chrome'] 会覆盖全局 viewport（实际 1280×720，
  // 命中矮屏紧凑布局）；先显式设大屏，再验证矮屏。mobile 保持原生视口。
  if (!isMobile) await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/login');

  const screen = page.locator('.login-page--minimal');
  const card = screen.locator('.login-card');
  const brand = screen.locator('.access-identity');
  const providers = screen.locator('.login-providers button');
  await expect(brand).toBeVisible();
  await expect(screen.locator('.access-art')).toHaveCount(0);
  await expect(card.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(providers).toHaveCount(3);
  await expect(providers.last()).toBeEnabled();
  const cardBox = await card.boundingBox();
  const first = await providers.first().boundingBox();
  const last = await providers.last().boundingBox();
  const viewport = page.viewportSize();
  if (!cardBox || !first || !last || !viewport) throw new Error('登录页布局未渲染');
  expect(Math.abs(cardBox.x + cardBox.width / 2 - viewport.width / 2)).toBeLessThan(2);
  expect(first.y).toBeCloseTo(last.y, 0);
  expect(last.x).toBeGreaterThan(first.x + first.width);
  expect((first.x + last.x + last.width) / 2).toBeCloseTo(viewport.width / 2, 0);
  for (const [index, name] of ['Google', 'GitHub', 'LinuxDO'].entries()) {
    const button = providers.nth(index);
    await expect(button).toHaveAccessibleName(`使用 ${name} 账号继续`);
    await expect(button).toHaveText('');
    await expect(button.locator('svg')).toBeVisible();
    await expect(button).toHaveCSS('border-radius', '50%');
    const box = (await button.boundingBox())!;
    expect(box.width).toBe(box.height);
    expect(box.width).toBeGreaterThanOrEqual(isMobile ? 44 : 40);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);

  if (!isMobile) {
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.goto('/login');
    const compactProviders = page.locator('.login-providers button');
    await expect(compactProviders).toHaveCount(3);
    await expect(compactProviders.last()).toBeEnabled();
    const compactBoxes = await compactProviders.evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      }),
    );
    expect(compactBoxes).toHaveLength(3);
    expect(compactBoxes[0].y).toBeCloseTo(compactBoxes[2].y, 0);
    expect(compactBoxes[2].x).toBeGreaterThan(compactBoxes[0].x);
    expect(compactBoxes.every((b) => b.x >= 0 && b.x + b.w <= 1366)).toBe(true);
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto('/login');
  }
  await expect(screen).toHaveCSS('background-color', 'rgb(255, 255, 255)');

  await screen.getByRole('button', { name: '切换主题' }).click();
  await expect(screen).toHaveCSS('background-color', 'rgb(22, 22, 22)');
  await expect(providers.first()).toBeVisible();
  await providers.first().focus();
  await page.keyboard.press('Tab');
  await expect(providers.nth(1)).toBeFocused();
  await expect(card.getByRole('textbox', { name: '邮箱 / 用户名' })).toBeVisible();
});

test('侧栏账户菜单可操作且未被收起的边栏裁掉', async ({ page, isMobile }) => {
  await loginAsAdmin(page);
  await page.goto('/');
  if (isMobile) {
    await page.locator('.mobile-menu-btn').click();
  } else {
    await page.locator('.sidebar-collapse-btn').click();
    await expect(page.locator('.sidebar-aside-collapsed')).toBeVisible();
  }
  const sidebar = page.locator(isMobile ? '.sidebar-aside-drawer' : '.sidebar-desktop');
  await sidebar.locator('.sidebar-user-btn').click();
  // trial 同时检查按钮中心是否能接收鼠标或触摸，不触发实际的退出登录。
  await sidebar.locator('.sidebar-user-menu-danger').click({ trial: true });
  const before = await page.evaluate(() => localStorage.getItem('theme'));
  await sidebar.getByRole('button', { name: /切换主题/ }).click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('theme'))).not.toEqual(before);
});

test('聊天工具和全局搜索不切换会话，不清空草稿', async ({ page, isMobile }) => {
  await loginAsAdmin(page);
  await page.goto('/chat');
  const draft = page.locator('.asst-composer textarea');
  await expect(page.locator('.asst-flow')).toBeVisible();
  await draft.fill('保留我的草稿');
  const title = await page.locator('.asst-title').innerText();
  if (isMobile) {
    const trigger = page.locator('.asst-top-more-btn');
    await trigger.click();
    await expect(page.locator('.asst-top-actions')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.asst-top-actions')).toBeHidden();
    await expect(trigger).toBeFocused();
  } else {
    const toggle = page.locator('.asst-history-toggle');
    await toggle.click();
    await expect(page.locator('.asst-layout > .asst-side')).toBeHidden();
    await toggle.click();
    await expect(page.locator('.asst-layout > .asst-side')).toBeVisible();
  }
  await page.locator('.asst-title').click();
  await page.keyboard.press('Control+k');
  await expect(page.locator('.global-search-input-row input')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.global-search-overlay')).toBeHidden();
  await expect(page.locator('.asst-title')).toHaveText(title);
  await expect(draft).toHaveValue('保留我的草稿');
});

test('仪表盘和状态栏共用首屏实时请求，刷新控件共用任务查询', async ({ page }) => {
  await loginAsAdmin(page);
  const paths = ['/api/dashboard/realtime', '/api/tokens/today', '/api/scheduled-tasks'];
  const counts = new Map<string, number>();
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (paths.includes(path)) counts.set(path, (counts.get(path) ?? 0) + 1);
  });
  await page.goto('/');
  await expect(page.locator('.report-overview .stat-card')).toHaveCount(6);
  await expect(page.locator('.statusline')).toBeVisible();
  for (const path of paths) expect(counts.get(path), path).toBe(1);
});

test('管理员聊天输入区和常驻状态行同时完整可见', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/chat');
  const composer = page.locator('.asst-composer');
  await expect(composer).toBeInViewport({ ratio: 1 });
  const status = await page.locator('.statusline').boundingBox();
  const area = await composer.boundingBox();
  expect(area!.y + area!.height).toBeLessThanOrEqual(status!.y);
  expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeLessThanOrEqual(1);
});

test('报表的自定义日期控件与统计卡片适配当前宽度', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/');
  await page.locator('.range-switcher-btn').last().click();
  await expect(page.locator('.range-custom-inputs input').last()).toBeInViewport();
  await expect(page.locator('.report-overview .stat-card')).toHaveCount(6);
  await expect(page.locator('.report-today')).toHaveCSS('background-image', 'none');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test('从链接直达外观设置时，选中项可见，切换主题后导航菜单同步', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await loginAsAdmin(page);
  await page.addInitScript(() => {
    localStorage.setItem('i18n_lang', 'en');
    localStorage.setItem('theme', 'light');
  });
  await page.goto('/settings?tab=display');
  const appearance = page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'Show', exact: true });
  const active = page.locator('.settings-nav-item[aria-current="page"]');
  await expect(appearance).toHaveAttribute('aria-current', 'page');
  await expect(active).toBeInViewport({ ratio: 1 });
  await page.getByRole('radio', { name: /Dark mode/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  if (await page.locator('.mobile-menu-btn').isVisible()) {
    await page.locator('.mobile-menu-btn').click();
  }
  await page.locator('.sidebar-user-btn:visible').click();
  const menu = page.locator('.sidebar-user-menu').filter({ visible: true });
  await expect(menu.locator('.sidebar-user-menu-hint')).toHaveCount(0);
  await menu.getByRole('button', { name: 'Toggle theme', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.getByRole('radio', { name: /Follow system/ })).toBeChecked();
});

for (const theme of ['light', 'dark'] as const) {
  test(`聊天新建页在 ${theme} 主题下保持输入框和导航可用`, async ({ page, isMobile }) => {
    await loginAsAdmin(page);
    await page.addInitScript((mode) => localStorage.setItem('theme', mode), theme);
    await page.goto('/chat');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const logo = page.locator(isMobile ? '.mobile-brand img' : '.sidebar-desktop .sidebar-head img');
    await expect(logo).toHaveCSS('filter', theme === 'dark' ? 'invert(1)' : 'none');
    await newChatSession(page);

    const empty = page.locator('.asst-empty');
    const area = page.locator('.asst-main');
    const composer = page.locator('.asst-composer');
    await expect(empty.getByRole('heading')).toBeVisible();
    await expect(composer).toBeInViewport({ ratio: 1 });
    await expect(composer).toHaveCSS('border-top-left-radius', '26px');
    await expect(composer).toHaveCSS('background-color', theme === 'dark' ? 'rgb(40, 40, 40)' : 'rgb(255, 255, 255)');
    await expect(composer.locator('textarea')).toBeEditable();

    const mainBox = (await area.boundingBox())!;
    const composerBox = (await composer.boundingBox())!;
    const bottomGap = mainBox.y + mainBox.height - composerBox.y - composerBox.height;
    if (isMobile) {
      expect(bottomGap).toBeLessThan(40);
      const suggestions = empty.locator('.asst-suggest');
      expect((await suggestions.first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
      const rows = await suggestions.evaluateAll((items) =>
        items.map((item) => Math.round(item.getBoundingClientRect().top)),
      );
      expect(rows).toHaveLength(4);
      expect(rows[0]).toBe(rows[1]);
      expect(rows[2]).toBe(rows[3]);
      expect(rows[2]).toBeGreaterThan(rows[0]);

      const add = (await composer.locator('.asst-round').first().boundingBox())!;
      const model = (await composer.locator('.asst-model-pill').boundingBox())!;
      const send = (await composer.locator('.asst-send').boundingBox())!;
      expect(Math.abs(add.y + add.height / 2 - send.y - send.height / 2)).toBeLessThan(2);
      expect(model.x + model.width).toBeLessThanOrEqual(send.x);
    } else {
      expect(bottomGap).toBeGreaterThan(60);
      const titleBox = (await empty.getByRole('heading').boundingBox())!;
      expect(composerBox.y).toBeGreaterThan(titleBox.y + titleBox.height);
      expect(composerBox.y - titleBox.y - titleBox.height).toBeLessThan(240);
      await expect(page.locator('.asst-layout > .asst-side .asst-new')).toBeVisible();
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  });
}

test('320px 英文聊天工具栏为输入和发送保留空间', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await loginAsAdmin(page);
  await page.addInitScript(() => localStorage.setItem('i18n_lang', 'en'));
  await page.goto('/chat');
  const composer = page.locator('.asst-composer');
  await expect(composer.locator('.asst-model-pill')).toBeVisible();
  await expect(composer.locator('.effort-pill')).toHaveCount(0);
  await composer.locator('textarea').fill('Draft');
  const send = composer.locator('.asst-send');
  await send.click({ trial: true });
  const modelBox = (await composer.locator('.asst-model-pill').boundingBox())!;
  const sendBox = (await send.boundingBox())!;
  expect(modelBox.x + modelBox.width).toBeLessThanOrEqual(sendBox.x);
  expect(Math.abs(modelBox.y + modelBox.height / 2 - sendBox.y - sendBox.height / 2)).toBeLessThan(2);
});

test('共享界面支持跳过导航，手机顶部显示当前页面并保留搜索和菜单', async ({ page, isMobile }) => {
  await loginAsAdmin(page);
  await page.goto('/model-manage');
  const title = page.getByRole('heading', { name: '模型管理', exact: true });
  await expect(title).toBeVisible();

  const skip = page.getByRole('link', { name: '跳到主要内容', exact: true });
  await skip.focus();
  await expect(skip).toBeInViewport();
  await skip.press('Enter');
  await expect(page.locator('#app-main')).toBeFocused();
  expect(new URL(page.url()).hash).toBe('');

  if (isMobile) {
    const header = page.locator('.mobile-topbar');
    await expect(header.locator('.mobile-brand')).toHaveText('模型管理');
    await expect(header.getByRole('button', { name: '搜索页面与配置项' })).toHaveCSS('height', '44px');
    await header.getByRole('button', { name: '打开菜单' }).click();
    await expect(page.locator('.sidebar-aside-drawer .nav-item[aria-current="page"]')).toHaveText('模型管理');
  } else {
    await expect(page.locator('.sidebar-desktop .nav-item[aria-current="page"]')).toHaveText('模型管理');
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(page.viewportSize()!.width);
});

test('设置搜索可以用方向键和 Enter 跳转，焦点停在目标区块', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/settings');
  const search = page.getByRole('searchbox', { name: '搜索设置项' });
  await search.fill('语言');
  const resultList = page.getByRole('group', { name: '设置项', exact: true });
  const result = resultList.getByRole('button', { name: /语言/ }).first();
  await expect(result).toBeVisible();
  await search.press('ArrowDown');
  await expect(result).toBeFocused();
  await result.press('ArrowUp');
  await expect(search).toBeFocused();
  await search.press('Enter');
  await expect(page).toHaveURL(/tab=display/);
  await expect(page.locator('#settings-sec-language')).toBeFocused();
  await expect(resultList).toBeHidden();
});
for (const theme of ['light', 'dark'] as const) {
  test(`个人中心在 ${theme} 主题保留账务快捷入口和安全设置`, async ({ page, isMobile, pageErrors }) => {
    await loginAsAdmin(page);
    await page.addInitScript((mode) => localStorage.setItem('theme', mode), theme);
    await page.goto('/profile');
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    const summary = page.getByRole('region', { name: '余额与签到' });
    await expect(summary.getByRole('link', { name: '打开个人钱包' })).toBeVisible();
    await expect(summary.getByRole('link', { name: '订单管理', exact: true })).toHaveAttribute('href', '/orders-admin');
    await expect(summary.getByRole('heading', { name: '每日签到' })).toBeVisible();
    const security = page.getByRole('region', { name: '账户安全' });
    await expect(security.getByLabel('新密码', { exact: true })).toBeEditable();
    await expect(security.getByRole('heading', { name: '第三方账号' })).toBeVisible();
    const dimensions = await page.locator('.profile-home').evaluate((element) => ({
      width: element.clientWidth, full: element.scrollWidth,
    }));
    expect(dimensions.full - dimensions.width).toBeLessThanOrEqual(1);
    const wallet = (await summary.locator('.profile-balance').boundingBox())!;
    const checkin = (await summary.getByRole('region', { name: '每日签到' }).boundingBox())!;
    if (isMobile) expect(checkin.y).toBeGreaterThanOrEqual(wallet.y + wallet.height);
    else expect(checkin.x).toBeGreaterThanOrEqual(wallet.x + wallet.width);
    expect(pageErrors).toEqual([]);
  });
}

test('接入向导的三项输入在桌面同排，在手机不挤出卡片', async ({ page, isMobile }) => {
  await loginAsAdmin(page);
  await page.goto('/');
  const form = page.locator('.gateway-setup form');
  const inputs = form.locator('.form-input');
  await expect(inputs).toHaveCount(3);
  await expect(form).toBeVisible();
  const bounds = await form.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return { left: rect.left, right: rect.right };
  });
  const fields = await inputs.evaluateAll(elements => elements.map(el => {
    const { left, right, top } = el.getBoundingClientRect();
    return { left, right, top };
  }));
  for (const field of fields) {
    expect(field.left).toBeGreaterThanOrEqual(bounds.left - 1);
    expect(field.right).toBeLessThanOrEqual(bounds.right + 1);
  }
  if (isMobile) expect(fields[2].top).toBeGreaterThan(fields[0].top);
  else expect(Math.abs(fields[0].top - fields[2].top)).toBeLessThan(2);
});

test('密钥用量数值和单位不被单元格截断', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/keys');
  const usage = page.locator('.keys-table .tk-usage-nums').first();
  await expect(usage).toBeAttached();
  await expect.poll(() => usage.evaluate(el => {
    const cell = el.closest('td')!;
    return el.scrollWidth <= el.clientWidth + 1 &&
      el.getBoundingClientRect().right <= cell.getBoundingClientRect().right + 1;
  })).toBe(true);
});
