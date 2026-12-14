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
