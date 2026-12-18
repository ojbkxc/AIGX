import { expect, loginAsAdmin, test } from './fixtures';

test('renders every original package with four-state verdicts, blockers and evidence', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/plugin-compatibility');
  await expect(page.getByRole('heading', { name: '插件兼容矩阵' })).toBeVisible();

  await expect(page.getByTestId('compat-summary-total')).toContainText('8');
  await expect(page.getByTestId('compat-summary-通过')).toContainText('0');
  await expect(page.getByTestId('compat-summary-不适用')).toContainText('1');
  await expect(page.getByTestId('compat-summary-未验证')).toContainText('4');
  await expect(page.getByTestId('compat-summary-阻塞')).toContainText('3');

  await expect(page.getByTestId('compat-verdict-atomcode')).toHaveText('未验证');
  await expect(page.getByTestId('compat-offline-atomcode')).toHaveText('仅离线证据');
  await expect(page.getByTestId('compat-verdict-codearts')).toHaveText('阻塞');
  await expect(page.getByTestId('compat-verdict-deepseek-web')).toHaveText('未验证');
  await expect(page.getByTestId('compat-verdict-ai-status-watch-js')).toHaveText('未验证');
  await expect(page.getByTestId('compat-verdict-ai-status-watch-zip')).toHaveText('阻塞');
  await expect(page.getByTestId('compat-verdict-claude-code')).toHaveText('阻塞');
  await expect(page.getByTestId('compat-verdict-magpie-litellm')).toHaveText('未验证');
  await expect(page.getByTestId('compat-verdict-magpie-session-title')).toHaveText('不适用');

  const codearts = page.getByTestId('compat-row-codearts');
  await codearts.locator(':scope > summary').click();
  await expect(codearts.getByTestId('compat-blocker-codearts')).toContainText('上游 v3.7.2 已拒绝该包');
  await expect(codearts.getByTestId('compat-step-codearts-run')).toContainText('仅离线证据');
  await expect(codearts.getByTestId('compat-step-codearts-install')).toContainText('未验证');
  await expect(codearts.getByText('通过', { exact: true })).toHaveCount(0);

  const claude = page.getByTestId('compat-row-claude-code');
  await claude.locator(':scope > summary').click();
  await expect(claude.getByTestId('compat-blocker-claude-code')).toContainText('缺少固定原包字节与摘要');
  await expect(claude.getByTestId('compat-synthetic-claude-code')).toContainText('合成样本');
  await claude.locator('.compat-evidence-details summary').click();
  await expect(claude.getByTestId('compat-evidence-claude-code-synthetic-static-ci'))
    .toContainText('合成样本（不作为原包通过依据）');

  const sessionTitle = page.getByTestId('compat-row-magpie-session-title');
  await sessionTitle.locator(':scope > summary').click();
  await expect(sessionTitle.getByText('不适用依据：上游不支持该包形态，见下方来源证据。')).toBeVisible();
  await expect(sessionTitle.getByTestId('compat-step-magpie-session-title-install')).toContainText('不适用');

  const atomcode = page.getByTestId('compat-row-atomcode');
  await atomcode.locator(':scope > summary').click();
  await expect(atomcode.getByTestId('compat-step-atomcode-configure')).toContainText('仅离线证据');
  await expect(atomcode.getByTestId('compat-step-atomcode-install')).toContainText('未验证');
  await expect(atomcode.getByTestId('compat-blocker-atomcode')).toHaveCount(0);

  const evidenceLinks = await page.locator('.compat-evidence-details a').evaluateAll(
    anchors => anchors.map(anchor => anchor.getAttribute('href') ?? ''),
  );
  expect(evidenceLinks.length).toBeGreaterThan(0);
  for (const href of evidenceLinks) expect(href).toMatch(/^https:\/\//);
  expect(evidenceLinks.some(href => href.includes('github.com/ojbkxc/AIGX/actions/runs/'))).toBe(true);

  // 页面导航回到插件总览
  await expect(page.getByRole('link', { name: '返回插件总览' })).toHaveAttribute('href', '/plugin-center');
});

test('renders the matrix in English', async ({ page }) => {
  await loginAsAdmin(page, { language: 'en' });
  await page.goto('/plugin-compatibility');
  await expect(page.getByRole('heading', { name: 'Plugin compatibility matrix' })).toBeVisible();
  await expect(page.getByTestId('compat-verdict-codearts')).toHaveText('Blocked');
  await expect(page.getByTestId('compat-verdict-magpie-session-title')).toHaveText('N/A');
  await expect(page.getByTestId('compat-summary-未验证')).toContainText('4');
});
