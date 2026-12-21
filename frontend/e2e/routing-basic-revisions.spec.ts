import { expect, loginAsAdmin, test } from './fixtures';

test('基础策略冲突保留草稿，不会把过期草稿重新提交', async ({ page }) => {
  await loginAsAdmin(page);
  let attempted = 0;
  await page.route('**/api/routing', async (route) => {
    if (route.request().method() === 'PUT') {
      attempted += 1;
      expect(route.request().postDataJSON()).toMatchObject({
        expected_revision: 'route-before',
        strategy: 'round_robin',
      });
      await route.fulfill({ status: 409, json: { success: false, message: 'Conflict' } });
      return;
    }
    await route.fulfill({ json: {
      revision: 'route-before', strategy: 'weighted', sticky: 'auto', enabled: true,
      profiles: { global: {}, models: {}, groups: [] },
      breaker: { enabled: false, threshold: 5, cooldown_secs: 30, success_threshold: 2 },
      scheduler_weights: { health_weight: 0.4, cost_weight: 0.4, rpm_weight: 0.2 },
    } });
  });
  await page.goto('/routing');
  await page.locator('.rt-workspace-base > summary').click();
  const basic = page.locator('.rt-workspace-base .card');
  const roundRobin = basic.getByRole('button', { name: '组内轮询' });
  await roundRobin.click();
  await basic.getByRole('button', { name: '保存更改' }).click();
  expect(attempted).toBe(0);
  const dialog = page.getByRole('dialog', { name: '确认修改基础策略' });
  await expect(dialog).toContainText('路由策略');
  await dialog.getByRole('button', { name: '保存更改' }).click();
  await expect(basic.getByRole('alert')).toContainText('本页草稿保留，未写入');
  await expect(roundRobin).toHaveAttribute('aria-pressed', 'true');
  await expect(basic.getByRole('button', { name: '保存更改' })).toBeDisabled();
  expect(attempted).toBe(1);
});

test('回滚先展示差异，然后带两个版本提交', async ({ page }) => {
  await loginAsAdmin(page);
  const current = { global: { strategy: 'round_robin' }, models: {}, groups: [] };
  const previous = { global: {}, models: {}, groups: [] };
  let writes = 0;
  await page.route('**/api/routing', (route) => route.fulfill({ json: {
    revision: 'r2', strategy: 'weighted', sticky: 'auto', enabled: true, profiles: current,
  } }));
  await page.route('**/api/routing/profiles/history', (route) => route.fulfill({ json: {
    revision: 'r2', previous: { revision: 'r1', profiles: previous },
  } }));
  await page.route('**/api/routing/profiles/restore', (route) => {
    writes += 1;
    expect(route.request().postDataJSON()).toEqual({ expected_revision: 'r2', target_revision: 'r1' });
    return route.fulfill({ json: { enabled: true, profiles: previous, revision: 'r3' } });
  });
  await page.goto('/routing');
  // 回滚入口在「档案工具」折叠区里。
  await page.getByText('档案工具', { exact: true }).click();
  await page.getByRole('button', { name: '查看上一版档案' }).click();
  const dialog = page.getByRole('dialog', { name: '回滚到上一版档案？' });
  await expect(dialog).toContainText('组内轮询');
  await expect(dialog).toContainText('不改变总开关或基础策略');
  expect(writes).toBe(0);
  await dialog.getByRole('button', { name: '确认回滚档案' }).click();
  await expect(page.getByText('已回滚到上一版路由档案。')).toBeVisible();
  expect(writes).toBe(1);
});
