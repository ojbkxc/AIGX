import { expect, loginAsAdmin, test } from './fixtures';

const stored = {
  enabled: true, ticketAutoReply: false, model: 'custom-ops-model', channel: 'old-channel',
  maxTurns: 23, approvalTimeoutSecs: 185, maxHistory: 74, reasoningEffort: 'medium',
  systemPrompt: 'A synthetic saved prompt', disabledTools: [], tools: [
    { name: 'update_channel', label: '修改供应渠道', description: '修改渠道配置。', risk: 'high' },
  ],
};

test('AI assistant exposes saved settings, patches only edited values, and never reports a rejected save as success', async ({ page }) => {
  await loginAsAdmin(page);
  await page.route('**/api/agent/config', (route) => route.fulfill({
    json: { success: true, data: { ...stored, effectiveModel: stored.model } },
  }));
  await page.route('**/api/channels', (route) => route.fulfill({
    json: { success: true, data: [{ id: 'old-channel', name: '历史渠道', status: 'disabled' }] },
  }));
  const writes: unknown[] = [];
  await page.route('**/api/agent/settings', (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { success: true, data: stored } });
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: writes.length === 1 ? { success: false } : {
      success: true, data: { ...stored, ticketAutoReply: true, approvalTimeoutSecs: 0 },
    } });
  });
  await page.goto('/agent');
  await page.getByRole('button', { name: '助手设置', exact: true }).click();
  const pane = page.getByRole('dialog', { name: '助手设置' });
  await expect(pane.getByText('当前生效模型：custom-ops-model', { exact: true })).toBeVisible();
  const save = pane.getByRole('button', { name: '保存更改' });
  await expect(save).toBeDisabled();
  const maxTurns = pane.getByLabel('单次最大轮数');
  await expect(maxTurns).toBeHidden();
  await pane.getByText('高级设置', { exact: true }).click();
  await expect(maxTurns).toHaveValue('23');
  await expect(pane.getByLabel('历史保留条数')).toHaveValue('74');
  await expect(pane.getByLabel('思考强度')).toHaveValue('medium');
  await expect(pane.getByLabel('锁定供应渠道')).toHaveValue('old-channel');
  await expect(pane.getByText('已锁定渠道不可用，系统不会自动解除锁定。')).toBeVisible();
  const timeout = pane.getByLabel('审批超时（秒）');
  await expect(timeout).toHaveValue('185');
  await timeout.fill('3601');
  await expect(save).toBeDisabled();
  await timeout.fill('0');
  await pane.getByRole('switch', { name: '工单自动处理', exact: true }).check();
  await save.click();
  await expect(pane.getByRole('alert')).toHaveText('未能确认保存。草稿保留，可重试。');
  await expect(timeout).toHaveValue('0');
  await expect(page.getByText('AI 助手设置已保存', { exact: true })).toHaveCount(0);
  await save.click();
  await expect(pane.getByText('无待保存修改', { exact: true })).toBeVisible();
  await expect(pane.getByText('已启用工单自动处理', { exact: true })).toBeVisible();
  await expect(save).toBeDisabled();
  expect(writes).toEqual([
    { ticket_auto_reply: true, approval_timeout_secs: 0 },
    { ticket_auto_reply: true, approval_timeout_secs: 0 },
  ]);
  expect(await pane.evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(await pane.evaluate((node) => node.clientWidth));
});

test('failed reads cannot create a default draft; closing a dirty assistant drawer requires a choice', async ({ page }) => {
  await loginAsAdmin(page);
  let gets = 0;
  let writes = 0;
  await page.route('**/api/agent/settings', (route) => {
    if (route.request().method() !== 'GET') { writes++; return route.fulfill({ json: { success: false } }); }
    gets++;
    return route.fulfill({ json: gets === 1 ? { success: false, data: stored } : { success: true, data: stored } });
  });
  await page.goto('/agent?settings=1');
  const pane = page.getByRole('dialog', { name: '助手设置' });
  await expect(pane.getByRole('alert')).toContainText('AI 助手设置加载失败');
  await expect(pane.getByRole('button', { name: '保存更改' })).toHaveCount(0);
  await pane.getByRole('button', { name: '重试' }).click();
  await pane.getByRole('button', { name: '使用自动模型' }).click();
  await expect(pane.getByText('自动选择模型', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(pane.getByRole('button', { name: '继续编辑' })).toBeVisible();
  await pane.getByRole('button', { name: '继续编辑' }).click();
  await expect(pane.getByText('自动选择模型', { exact: true })).toBeVisible();
  await pane.getByRole('button', { name: '关闭', exact: true }).click();
  await pane.getByRole('button', { name: '放弃更改' }).click();
  await expect(pane).toHaveCount(0);
  await page.getByRole('button', { name: '助手设置', exact: true }).click();
  await expect(pane.getByRole('button', { name: 'custom-ops-model', exact: true })).toBeVisible();
  expect(writes).toBe(0);
});
