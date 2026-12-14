import { expect, loginAsAdmin, test } from './fixtures';

test('English channel diagnostics describes a probe deadline without showing raw backend diagnostics', async ({ page }) => {
  await loginAsAdmin(page, { language: 'en' });
  await page.route('**/api/diagnostics/summary', (route) => route.fulfill({ json: {
    success: true,
    data: {
      channels: { total: 1, enabled: 1, circuit_open: 0, circuit_halfopen: 0, cooldown: 0 },
      today_usage: { requests: 0, success_rate: 0, input_tokens: 0, output_tokens: 0 },
      errors_24h: { total_failures: 0, top: [] },
      runtime: { version: 'fixture' },
    },
  } }));
  await page.route('**/api/diagnostics/channels', (route) => route.fulfill({
    status: 504,
    json: { success: false, error: { message: 'raw deadline diagnostic fixture' } },
  }));
  await page.goto('/channels?tab=health');
  await page.getByRole('button', { name: 'Start Probe' }).click();
  await expect(page.getByText('The probe timed out before all results arrived.')).toBeVisible();
  await expect(page.getByText('raw deadline diagnostic fixture')).toHaveCount(0);
});

test('a malformed tool catalog is a visible read error, not an empty tool list', async ({ page }) => {
  await loginAsAdmin(page, { language: 'en' });
  await page.route('**/api/tools/servers', (route) => route.fulfill({
    json: { success: true, data: { fixture_wrong_shape: [] } },
  }));
  await page.goto('/tools');
  await expect(page.getByText('Could not load the tool service list.')).toBeVisible();
  await expect(page.getByText('No matching tool services')).toHaveCount(0);
});
