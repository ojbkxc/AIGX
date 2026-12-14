import { expect, test } from './fixtures';

test('switching accounts on a shared browser never flashes another owner’s Dreamland cache', async ({ page }) => {
  await page.addInitScript(() => {
    const store = (key: string, value: unknown) => localStorage.setItem(key, JSON.stringify(value));
    localStorage.setItem('token', 'fixture-A');
    localStorage.setItem('role', 'user');
    localStorage.setItem('i18n_lang', 'zh');
    localStorage.setItem('expires_at', String(Date.now() + 3600_000));
    store('aigx_dreamland_characters', [{ id: 'legacy', name: 'Unowned Legacy Card' }]);
    store('aigx_dreamland_personas', [{ id: 'legacy', name: 'Unowned Legacy Persona' }]);
    for (const who of ['A', 'B']) {
      store(`aigx.dreamland.owner.v1.owner-${who}.aigx_dreamland_characters`, [{ id: 'same', name: `Private Card ${who}` }]);
      store(`aigx.dreamland.owner.v1.owner-${who}.aigx_dreamland_personas`, [{ id: 'same', name: `Private Persona ${who}` }]);
    }
  });
  let unblockB!: () => void;
  const readyB = new Promise<void>((resolve) => { unblockB = resolve; });
  await page.route('**/api/users/me', async (route) => {
    const isB = route.request().headers().authorization === 'Bearer fixture-B';
    if (isB) await readyB;
    await route.fulfill({ json: { success: true, data: { id: isB ? 'owner-B' : 'owner-A', role: 'user' } } });
  });
  await page.route('**/api/dreamland/characters', (route) => route.fulfill({ status: 503, json: { success: false } }));
  await page.goto('/dreamland');
  await expect(page.getByRole('heading', { name: 'Private Card A' })).toBeVisible();
  const bRequest = page.waitForRequest((request) => request.url().endsWith('/api/users/me') && request.headers().authorization === 'Bearer fixture-B');
  await page.evaluate(() => {
    localStorage.setItem('token', 'fixture-B');
    window.dispatchEvent(new StorageEvent('storage', { key: 'token', oldValue: 'fixture-A', newValue: 'fixture-B' }));
  });
  await bRequest;
  await expect(page.getByText('Private Card A')).toHaveCount(0);
  await expect(page.getByText('Private Card B')).toHaveCount(0);
  await expect(page.getByText('Unowned Legacy Card')).toHaveCount(0);
  unblockB();
  await expect(page.getByRole('heading', { name: 'Private Card B' })).toBeVisible();
  await page.locator('.dreamland-extra-actions summary').click();
  await page.getByRole('button', { name: '我的人设' }).click();
  await expect(page.getByText('Private Persona B')).toBeVisible();
  await expect(page.getByText('Private Persona A')).toHaveCount(0);
  await expect(page.getByText('Unowned Legacy Persona')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('aigx_dreamland_characters'))).toContain('Unowned Legacy Card');
});
