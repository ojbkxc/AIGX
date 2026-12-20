import { expect, loginAsAdmin, test } from './fixtures';

test('renders every original package with four-state verdicts, blockers and evidence', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/plugin-compatibility');
  await expect(page.getByRole('heading', { name: '插件兼容矩阵' })).toBeVisible();

  await expect(page.getByTestId('compat-summary-total')).toContainText('17');
  await expect(page.getByTestId('compat-summary-通过')).toContainText('0');
  await expect(page.getByTestId('compat-summary-不适用')).toContainText('5');
  await expect(page.getByTestId('compat-summary-未验证')).toContainText('6');
  await expect(page.getByTestId('compat-summary-阻塞')).toContainText('6');

  await expect(page.getByTestId('compat-verdict-atomcode')).toHaveText('未验证');
  await expect(page.getByTestId('compat-offline-atomcode')).toHaveText('仅离线证据');
  await expect(page.getByTestId('compat-verdict-codearts')).toHaveText('阻塞');
  await expect(page.getByTestId('compat-verdict-workbuddy')).toHaveText('阻塞');
  await expect(page.getByTestId('compat-verdict-workbuddy-intl')).toHaveText('阻塞');
  await expect(page.getByTestId('compat-verdict-raccoon')).toHaveText('阻塞');
  await expect(page.getByTestId('compat-verdict-loomy')).toHaveText('未验证');
  await expect(page.getByTestId('compat-verdict-magpie-community-provider')).toHaveText('未验证');
  await expect(page.getByTestId('compat-verdict-magpie-community-hooks')).toHaveText('不适用');
  await expect(page.getByTestId('compat-verdict-magpie-community-tools')).toHaveText('不适用');
  await expect(page.getByTestId('compat-verdict-magpie-community-agents')).toHaveText('不适用');
  await expect(page.getByTestId('compat-verdict-magpie-community-pages')).toHaveText('不适用');
  await expect(page.getByTestId('compat-verdict-deepseek-web')).toHaveText('未验证');
  await expect(page.getByTestId('compat-verdict-ai-status-watch-js')).toHaveText('未验证');
  await expect(page.getByTestId('compat-verdict-ai-status-watch-zip')).toHaveText('阻塞');
  await expect(page.getByTestId('compat-verdict-claude-code')).toHaveText('阻塞');
  await expect(page.getByTestId('compat-verdict-magpie-litellm')).toHaveText('未验证');
  await expect(page.getByTestId('compat-verdict-magpie-session-title')).toHaveText('不适用');

  await expect(page.getByTestId('compat-catalog-limits'))
    .toContainText('最多 1024 个模型、单个模型 ID 最多 512 字节、每账号合计最多 256 KiB');
  await expect(page.getByTestId('compat-catalog-limits'))
    .toContainText('not_refreshed / incomplete');

  const workbuddy = page.getByTestId('compat-row-workbuddy');
  await workbuddy.locator(':scope > summary').click();
  await expect(workbuddy.getByTestId('compat-blocker-workbuddy')).toContainText('上游 v3.7.2 已拒绝该包');
  await workbuddy.locator('.compat-evidence-details summary').click();
  await expect(workbuddy.getByTestId('compat-evidence-workbuddy-release-asset')).toContainText('原包证据');
  await expect(workbuddy.getByText('通过', { exact: true })).toHaveCount(0);

  const loomy = page.getByTestId('compat-row-loomy');
  await loomy.locator(':scope > summary').click();
  await expect(loomy.getByTestId('compat-step-loomy-install')).toContainText('未验证');
  await expect(loomy.getByText('通过', { exact: true })).toHaveCount(0);

  const communityProvider = page.getByTestId('compat-row-magpie-community-provider');
  await communityProvider.locator(':scope > summary').click();
  await expect(communityProvider.getByText('原包源码树已核验')).toBeVisible();
  await expect(communityProvider.getByTestId('compat-step-magpie-community-provider-run')).toContainText('未验证');
  await expect(communityProvider.getByText('通过', { exact: true })).toHaveCount(0);

  const communityHooks = page.getByTestId('compat-row-magpie-community-hooks');
  await communityHooks.locator(':scope > summary').click();
  await expect(communityHooks.getByText('不适用依据：上游不支持该包形态，见下方来源证据。')).toBeVisible();
  await expect(communityHooks.getByTestId('compat-step-magpie-community-hooks-install')).toContainText('不适用');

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
  await expect(page.getByTestId('compat-verdict-workbuddy')).toHaveText('Blocked');
  await expect(page.getByTestId('compat-verdict-loomy')).toHaveText('Unverified');
  await expect(page.getByTestId('compat-verdict-magpie-community-hooks')).toHaveText('N/A');
  await expect(page.getByTestId('compat-verdict-magpie-session-title')).toHaveText('N/A');
  await expect(page.getByTestId('compat-summary-未验证')).toContainText('6');
});

test('deep-links to one ecosystem and keeps the other evidence out of the summary', async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto('/plugin-compatibility?ecosystem=magpie');
  const filters = page.getByRole('navigation', { name: '插件生态筛选' });
  await expect(filters.getByRole('link', { name: '喜鹊（Magpie）插件' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('compat-summary-total')).toContainText('7');
  await expect(page.getByTestId('compat-row-workbuddy')).toHaveCount(0);
  await expect(page.getByTestId('compat-row-magpie-community-tools')).toBeVisible();
  await filters.getByRole('link', { name: 'A2A 原生插件' }).click();
  await expect(page).toHaveURL(url => url.searchParams.get('ecosystem') === 'a2a');
  await expect(page.getByTestId('compat-summary-total')).toContainText('10');
  await expect(page.getByTestId('compat-row-workbuddy')).toBeVisible();
  await expect(page.getByTestId('compat-row-magpie-community-tools')).toHaveCount(0);
  await filters.getByRole('link', { name: '全部生态' }).click();
  await expect(page.getByTestId('compat-summary-total')).toContainText('17');
});
