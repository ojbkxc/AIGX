import { expect, loginAsAdmin, test } from './fixtures';

test('a saved English preference renders the admin order deep link in English from first mount', async ({ page }) => {
  await loginAsAdmin(page, { language: 'en' });
  const geoReads: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/public/geo-lang') geoReads.push(request.url());
  });
  await page.addInitScript(() => {
    const root = window as typeof window & { __localeSawChineseOrderHeading?: boolean };
    new MutationObserver(() => {
      if ([...document.querySelectorAll('h1, h2')].some((h) => /订单管理|充值订单/.test(h.textContent ?? ''))) {
        root.__localeSawChineseOrderHeading = true;
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });

  await page.goto('/orders-admin');
  await expect(page.getByRole('button', { name: 'Create order', exact: true })).toBeVisible();
  expect(geoReads).toEqual([]);
  expect(await page.evaluate(() =>
    (window as typeof window & { __localeSawChineseOrderHeading?: boolean }).__localeSawChineseOrderHeading,
  )).toBeUndefined();
});

test('manual language choice wins when an earlier GeoIP response arrives late', async ({ page }) => {
  await loginAsAdmin(page, { language: null });
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    const stubbedWindow = window as typeof window & { __respondToGeo?: () => void };
    window.fetch = (input, init) => {
      const address = typeof input === 'string' ? input : input instanceof Request ? input.url : input.href;
      if (new URL(address, window.location.href).pathname !== '/api/public/geo-lang') {
        return original(input, init);
      }
      // A response can already be in flight when cancellation occurs. Keep a
      // deferred reply here so even a slow test run verifies precedence.
      return new Promise<Response>((resolve) => {
        stubbedWindow.__respondToGeo = () => resolve(Response.json({ success: true, data: { lang: 'zh' } }));
      });
    };
  });
  await page.goto('/settings?tab=display');
  const panel = page.locator('#settings-sec-language');
  await expect(panel.getByRole('heading', { name: '语言', exact: true })).toBeVisible();
  await panel.getByRole('combobox').selectOption('en');
  await expect(panel.getByRole('heading', { name: 'Language', exact: true })).toBeVisible();
  await page.evaluate(async () => {
    const respond = (window as typeof window & { __respondToGeo?: () => void }).__respondToGeo;
    if (!respond) throw new Error('GeoIP startup request was not started');
    respond();
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await expect(panel.getByRole('heading', { name: 'Language', exact: true })).toBeVisible();
  await expect(panel.getByRole('combobox')).toHaveValue('en');
  expect(await page.evaluate(() => localStorage.getItem('i18n_lang'))).toBe('en');
});

test('login language button shows the current language and switches both ways', async ({ page }) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem('i18n_lang')) localStorage.setItem('i18n_lang', 'zh');
  });
  await page.goto('/login');
  await expect(page.getByRole('heading', { name: '欢迎回来', exact: true })).toBeVisible();
  const chinese = page.getByRole('button', { name: /^简体中文.*English$/ });
  await expect(chinese).toHaveText('简体中文');
  await chinese.click();
  await expect(page.getByRole('heading', { name: 'Welcome back', exact: true })).toBeVisible();
  const english = page.getByRole('button', { name: /^English.*简体中文$/ });
  await expect(english).toHaveText('English');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');

  await page.goto('/register');
  await expect(page.getByRole('heading', { name: 'Create Account', exact: true })).toBeVisible();
  await expect(english).toHaveText('English');
  await english.click();
  await expect(page.getByRole('heading', { name: '创建账号', exact: true })).toBeVisible();
  await expect(chinese).toHaveText('简体中文');
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('i18n_lang'))).toBe('zh');
});

test('signed-in account menu shows the active language on desktop and mobile', async ({ page, isMobile }) => {
  await loginAsAdmin(page, { language: null });
  await page.addInitScript(() => {
    if (!localStorage.getItem('i18n_lang')) localStorage.setItem('i18n_lang', 'zh');
  });
  const openAccount = async (english: boolean) => {
    if (isMobile) await page.getByRole('button', { name: english ? 'Open menu' : '打开菜单', exact: true }).click();
    await page.getByRole('button', { name: english ? 'Account menu' : '账户菜单', exact: true }).click();
  };
  await page.goto('/');
  await openAccount(false);
  const current = page.getByRole('combobox', { name: '切换语言' });
  await expect(current).toHaveValue('zh');
  await expect(current.locator('option:checked')).toHaveText('简体中文');
  await current.selectOption('en');
  const english = page.getByRole('combobox', { name: 'Switch language' });
  await expect(english).toHaveValue('en');
  await expect(english.locator('option:checked')).toHaveText('English');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.reload();
  await openAccount(true);
  await expect(english).toHaveValue('en');
  await english.selectOption('zh');
  await expect(current).toHaveValue('zh');
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
});
