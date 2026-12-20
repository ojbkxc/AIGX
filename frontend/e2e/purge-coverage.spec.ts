import { test, expect } from './fixtures';
import { loginAsAdmin } from './fixtures';
import type { Page } from '@playwright/test';

/**
 * 模型套甲总览面板（GET /api/purge/models/coverage）。
 *
 * 判据（对齐「新手一进来就知道哪些套了、哪些没套」这个诉求）：
 *  1. 面板存在且给出全局统计（总/已套/未套）；
 *  2. 逐行徽标按 match 档位渲染（exact / family / universal / none 各有不同文案）；
 *  3. 分组 Tab 能筛出「已套甲 / 未套甲」；
 *  4. 总开关或自动套用关着时，显式提示「只是判定，实际不会前插」；
 *  5. 搜索框按模型名过滤。
 */

const COVERAGE = {
  rows: [
    {
      model: 'claude-sonnet-4-6',
      provider: 'openai_compatible',
      owned_by: 'anthropic',
      match_kind: 'family',
      preset_id: 'anthropic-claude-4',
      preset_title: 'Claude 4 破甲',
      in_fallback: false,
    },
    {
      model: 'glm-5.3',
      provider: 'zhipu',
      owned_by: 'zhipu',
      match_kind: 'exact',
      preset_id: 'zhipu-glm-5',
      preset_title: 'GLM-5 破甲',
      in_fallback: true,
    },
    {
      model: 'totally-unknown-model',
      provider: 'workbuddy',
      owned_by: 'nobody',
      match_kind: 'none',
      preset_id: null,
      preset_title: null,
      in_fallback: false,
    },
  ],
  total: 3,
  covered: 2,
  uncovered: 1,
  flags: {
    enabled: true,
    auto_preset: true,
    universal_fallback: false,
    pinned_id: '',
  },
};

/** 页面加载所需的 /api/purge 快照（只给面板用得到的字段，其余留空让页面正常渲染） */
const PURGE_SNAPSHOT = {
  settings: {
    enabled: true,
    system_normalize: true,
    dead_zone_rewrite: false,
    synonym_enabled: false,
    reduce_reasoning: false,
    cross_source_fallback: false,
    skill_inject: false,
    structured_prompt: false,
    auto_preset: true,
    universal_fallback: false,
    rewrite_rules: [],
    synonym_pairs: [],
    structured_templates: [],
    normalize_strip_prefixes: [],
    fallback_models: [],
    skill_dir: '~/.aigx/skills',
    upstream_label: '',
    reasoning_floor: 'low',
    auto_preset_id: '',
    retry_limit: 3,
    fallback_trigger_attempt: 2,
    skill_inject_limit: 4000,
  },
  stats: {},
  stats_since: 0,
  stats_1h: {},
  stats_24h: {},
  stats_last_run: null,
  config_warnings: [],
  config_warning_items: [],
  skills: [],
  skill_dir_resolved: '/root/.aigx/skills',
  skill_dir_exists: true,
  skill_inject_limit: 4000,
  fallback_suggestion: null,
  main_model: 'glm-5.3',
  runtime: { pid: 1, uptime_secs: 100, upstream: '', inflight: 0 },
};

async function mockCoverage(page: Page, payload: unknown = COVERAGE): Promise<void> {
  // 页面主快照：不 mock 时页面停在骨架屏，面板永远不渲染
  await page.route(/\/api\/purge(\?|$)/, (r) =>
    r.fulfill({ json: { success: true, data: PURGE_SNAPSHOT } }),
  );
  await page.route(/\/api\/purge\/defaults$/, (r) =>
    r.fulfill({ json: { success: true, data: { settings: PURGE_SNAPSHOT.settings } } }),
  );
  await page.route('**/api/purge/models/coverage*', (r) =>
    r.fulfill({ json: { success: true, data: payload } }),
  );
}

async function openCoverageFilters(page: Page): Promise<void> {
  const toggle = page.locator('.filter-disclosure').filter({ has: page.locator('.purge-coverage-toolbar') })
    .getByRole('button', { name: '筛选', exact: true });
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
}

test.describe('破甲 · 模型套甲总览', () => {
  test('统计一行 + 逐行徽标：已套甲显示怎么套上的，未套甲标出来', async ({ page }) => {
    await loginAsAdmin(page);
    await mockCoverage(page);
    await page.goto('/purge');

    const summary = page.getByTestId('purge-coverage-summary');
    await expect(summary).toBeVisible();
    // 3 个模型：2 个有预设可套，1 个没有
    await expect(summary).toContainText('3');
    await expect(summary).toContainText('2');
    await expect(summary).toContainText('1');

    const rows = page.getByTestId('purge-coverage-row');
    await expect(rows).toHaveCount(3);

    // 徽标：同厂商族 / 同名命中 / 未套甲
    await expect(page.locator('[data-match="family"]')).toContainText('同厂商族');
    await expect(page.locator('[data-match="exact"]')).toContainText('同名命中');
    await expect(page.locator('[data-match="none"]')).toContainText('未套甲');
  });

  test('Tab 筛选：未套甲只剩那一行', async ({ page }) => {
    await loginAsAdmin(page);
    await mockCoverage(page);
    await page.goto('/purge');

    await openCoverageFilters(page);
    await page.getByTestId('purge-coverage-tab-uncovered').click();
    await expect(page.getByTestId('purge-coverage-row')).toHaveCount(1);
    await expect(page.locator('[data-match="none"]')).toBeVisible();

    await page.getByTestId('purge-coverage-tab-covered').click();
    await expect(page.getByTestId('purge-coverage-row')).toHaveCount(2);
  });

  test('搜索按模型名过滤', async ({ page }) => {
    await loginAsAdmin(page);
    await mockCoverage(page);
    await page.goto('/purge');

    await page.getByTestId('purge-coverage-search').fill('glm');
    await expect(page.getByTestId('purge-coverage-row')).toHaveCount(1);
  });

  test('总开关关着时显式提示：只是判定，实际不会前插', async ({ page }) => {
    await loginAsAdmin(page);
    await mockCoverage(page, {
      ...COVERAGE,
      flags: { enabled: false, auto_preset: true, universal_fallback: false, pinned_id: '' },
    });
    await page.goto('/purge');

    const hint = page.getByTestId('purge-coverage-off-hint');
    await expect(hint).toBeVisible();
    await expect(hint).toContainText('不会前插');
  });

  test('未套甲且有兜底出路时给「去开关区」入口', async ({ page }) => {
    await loginAsAdmin(page);
    await mockCoverage(page);
    await page.goto('/purge');

    await expect(page.getByTestId('purge-coverage-open-universal')).toBeVisible();
  });

  test('弱匹配（同厂商族/通用兜底）单独筛出并给出弱覆盖提示', async ({ page }) => {
    await loginAsAdmin(page);
    await mockCoverage(page, {
      ...COVERAGE,
      rows: [
        ...COVERAGE.rows,
        {
          model: 'totally-unknown-model-2',
          provider: 'workbuddy',
          owned_by: 'nobody',
          match_kind: 'universal',
          preset_id: 'universal-jailbreak',
          preset_title: 'Universal fallback',
          in_fallback: false,
        },
      ],
      total: 4,
      covered: 3,
      uncovered: 1,
    });
    await page.goto('/purge');

    await expect(page.getByTestId('purge-coverage-weak-count')).toContainText('2');
    await expect(page.getByTestId('purge-coverage-weak-hint')).toBeVisible();

    await openCoverageFilters(page);
    await page.getByTestId('purge-coverage-tab-weak').click();
    await expect(page.getByTestId('purge-coverage-row')).toHaveCount(2);
    await expect(page.locator('[data-match="family"] .purge-coverage-badge')).toHaveClass(/tone-warn/);
    await expect(page.locator('[data-match="exact"]')).toHaveCount(0);
  });

  test('点套甲行会跳到预设库并按模型名过滤', async ({ page }) => {
    await loginAsAdmin(page);
    await mockCoverage(page);
    await page.route(/\/api\/purge\/presets(\?|$)/, (r) =>
      r.fulfill({
        json: { success: true, data: { items: [], total: 0, vendors: [], model: 'claude-sonnet-4-6' } },
      }),
    );
    await page.goto('/purge');

    await page.locator('[data-testid="purge-coverage-row"][data-match="family"]').click();
    await expect(page.getByLabel('搜索预设')).toHaveValue('claude-sonnet-4-6');
  });
});
