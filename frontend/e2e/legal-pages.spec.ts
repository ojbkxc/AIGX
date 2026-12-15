import { expect, test } from '@playwright/test';

test('terms and privacy are readable and cross-linked without a login', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('i18n_lang', 'zh'));
  await page.goto('/privacy');
  await expect(page).toHaveURL(/\/privacy$/);
  await expect(page.getByRole('heading', { level: 1, name: '隐私政策' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '模型请求与日志' })).toBeVisible();
  await page.getByRole('link', { name: '使用条款' }).click();
  await expect(page).toHaveURL(/\/terms$/);
  await expect(page.getByRole('heading', { level: 1, name: '使用条款' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '充值、套餐和用量' })).toBeVisible();
  await expect(page.getByRole('link', { name: '返回登录' })).toHaveAttribute('href', '/login');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
});

test('disabled policies are not shown and custom terms remain literal text', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('i18n_lang', 'zh'));
  await page.route('**/api/public/legal', route => route.fulfill({ json: { success: true, data: {
    terms_enabled: true, privacy_enabled: false, terms_text: '第一段\n\n<strong>原样显示</strong>',
    privacy_text: '不应公开的文本',
  } } }));
  await page.goto('/login');
  await expect(page.getByRole('link', { name: '使用条款' })).toBeVisible();
  await expect(page.getByRole('link', { name: '隐私政策' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '欢迎回来' })).toBeVisible();
  await page.goto('/privacy');
  await expect(page.getByText('这份文件未公开。')).toBeVisible();
  await expect(page.getByText('不应公开的文本')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '模型请求与日志' })).toHaveCount(0);
  await page.getByRole('link', { name: '使用条款' }).click();
  await expect(page.getByText('本服务不面向中国大陆地区提供，请勿在中国大陆地区使用。')).toBeVisible();
  await expect(page.locator('.legal-custom')).toHaveText('第一段 <strong>原样显示</strong>');
  await expect(page.locator('.legal-custom strong')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '充值、套餐和用量' })).toHaveCount(0);
});

test('a fetch failure does not show defaults and retry recovers', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('i18n_lang', 'zh'));
  let calls = 0;
  await page.route('**/api/public/legal', route => ++calls === 1 ? route.fulfill({ status: 503 }) : route.fulfill({
    json: { success: true, data: { terms_enabled: true, privacy_enabled: true, terms_text: '', privacy_text: '' } },
  }));
  await page.goto('/terms');
  await expect(page.getByRole('alert')).toHaveText('暂时无法加载这份文件。');
  await expect(page.getByRole('heading', { name: '充值、套餐和用量' })).toHaveCount(0);
  await page.getByRole('button', { name: '重试' }).click();
  await expect(page.getByRole('heading', { name: '充值、套餐和用量' })).toBeVisible();
  await expect(page.getByText('本服务不面向中国大陆地区提供，请勿在中国大陆地区使用。')).toBeVisible();
});

for (const english of [false, true]) {
  test(`Singapore is a separate operator note in both ${english ? 'English' : 'Chinese'} documents`, async ({ page }) => {
    await page.addInitScript((locale) => localStorage.setItem('i18n_lang', locale), english ? 'en' : 'zh');
    await page.route('**/api/public/legal', (route) => route.fulfill({
      json: { success: true, data: { terms_enabled: true, privacy_enabled: true, terms_text: '',
        privacy_text: 'Existing custom privacy text.', operator_location: 'singapore' } },
    }));
    const notice = page.getByText(english ? 'The operator of this site is based in Singapore.' : '本站运营方位于新加坡。', { exact: true });
    await page.goto('/terms');
    await expect(notice).toBeVisible();
    await expect(page.getByRole('heading', { name: english ? 'Operator and support' : '运营方与联系' })).toBeVisible();
    await page.goto('/privacy');
    await expect(notice).toBeVisible();
    await expect(page.locator('.legal-custom')).toHaveText('Existing custom privacy text.');
  });
}
