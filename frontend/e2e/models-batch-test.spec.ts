import { test, expect, loginAsAdmin } from './fixtures';

/**
 * 模型批量测试 / 批量指纹检测（A2A v3.7.4 对齐）E2E。
 *
 * 本地 API 桩只验证前端契约与交互；真实账号/真实上游/真实原包验收不在本文件。
 * 桌面用例在 desktop project 跑；窄屏用例在 desktop project 内显式切 390×844。
 */

function fixtureModels() {
  return [
    {
      provider: 'openai_compatible',
      provider_label: 'OpenAI 兼容',
      id: 'alpha-model',
      source: 'builtin',
      enabled: true,
      default_enabled: true,
      sources: [{ kind: 'channel', channel_id: 'ch-1', name: 'Channel One' }],
      owned_by: 'zhipu',
      context_length: 128000,
      capabilities: ['chat'],
      price: null,
      model_ratio: 1,
      reasoning_levels: ['low', 'high'],
      aliases: ['alpha-public'],
      alias_entries: [{ alias: 'alpha-public', target: 'alpha-model', enabled: true }],
    },
    {
      provider: 'openai_compatible',
      provider_label: 'OpenAI 兼容',
      id: 'beta-model',
      source: 'builtin',
      enabled: true,
      default_enabled: true,
      sources: [{ kind: 'channel', channel_id: 'ch-1', name: 'Channel One' }],
      owned_by: 'aigx',
      context_length: null,
      capabilities: ['chat'],
      price: null,
      model_ratio: 1,
      aliases: ['beta-public', 'beta-off'],
      alias_entries: [
        { alias: 'beta-public', target: 'beta-model', enabled: true },
        { alias: 'beta-off', target: 'beta-model', enabled: false },
      ],
    },
    {
      provider: 'openai_compatible',
      provider_label: 'OpenAI 兼容',
      id: 'gamma-embed',
      source: 'builtin',
      enabled: true,
      default_enabled: true,
      sources: [{ kind: 'channel', channel_id: 'ch-1', name: 'Channel One' }],
      owned_by: 'aigx',
      context_length: null,
      capabilities: ['embedding'],
      price: null,
      model_ratio: 1,
      aliases: [],
      alias_entries: [],
    },
  ];
}

function fixtureView(models = fixtureModels()) {
  return {
    providers: [{
      id: 'openai_compatible',
      label: 'OpenAI 兼容',
      total: models.length,
      enabled: models.filter((m) => m.enabled).length,
      account: false,
    }],
    models,
    mappings: [],
    mappingsFlat: {},
    unpriced: models.length,
  };
}

async function setup(page: import('@playwright/test').Page) {
  await loginAsAdmin(page, { sessions: [] });
  const view = fixtureView();
  await page.route('**/api/models/manage', (route) =>
    route.fulfill({ json: { success: true, data: view } }),
  );
  await page.goto('/model-manage');
  await expect(page.locator('h1')).toContainText('模型管理');
  await expect(page.locator('input[aria-label="选择 alpha-model"]')).toBeVisible();
  return view;
}

const KEY_ALPHA = 'openai_compatible|alpha-model';
const KEY_BETA = 'openai_compatible|beta-model';

test.describe('模型批量测试与指纹检测', () => {
  test('collapsed batch keeps its original models and results only on this page', async ({ page, pageErrors }) => {
    await setup(page);
    let calls = 0;
    await page.route('**/api/models/test', route => {
      calls++;
      return route.fulfill({ json: { success: true, data: { ok: true } } });
    });
    await page.getByLabel('选择 alpha-model', { exact: true }).check();
    await page.getByTestId('batch-open-connectivity').click();
    const dialog = page.getByRole('dialog', { name: '批量模型测试（连通性）' });
    await dialog.getByTestId('batch-run').click();
    await expect(dialog.getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveText('通过');
    await dialog.getByTestId('batch-minimize').click();
    const capsule = page.getByTestId('batch-session');
    await expect(capsule.getByRole('status')).toHaveText('已完成 · 1/1');
    await page.getByLabel('选择 alpha-model', { exact: true }).uncheck();
    await page.getByLabel('选择 beta-model', { exact: true }).check();
    await expect(page.getByTestId('batch-open-connectivity')).toBeDisabled();
    await capsule.getByRole('button').click();
    await expect(dialog.getByTestId(`batch-status-${KEY_ALPHA}`)).toHaveText('通过');
    await expect(dialog.getByTestId(`batch-status-${KEY_BETA}`)).toHaveCount(0);
    await dialog.getByTestId('batch-minimize').click();
    await page.reload();
    await expect(page.getByLabel('选择 beta-model', { exact: true })).toBeVisible();
    await expect(capsule).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    expect(calls).toBe(1);
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('connectivity: shows upstream vs alias, wires options, and retries failed models only', async ({ page, pageErrors, isMobile }) => {
    test.skip(Boolean(isMobile), 'desktop project covers this flow');
    await setup(page);
    const calls: Array<Record<string, unknown>> = [];
    let betaCalls = 0;
    await page.route('**/api/models/test', async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      calls.push(body);
      if (body.model === 'beta-model') {
        betaCalls += 1;
        if (betaCalls === 1) {
          return route.fulfill({
            json: {
              success: true,
              data: { ok: false, status: 429, error_code: 'routing_cooldown', error: 'upstream cooldown active' },
            },
          });
        }
        return route.fulfill({ json: { success: true, data: { ok: true, ttfb_ms: 40, duration_ms: 300 } } });
      }
      return route.fulfill({ json: { success: true, data: { ok: true, ttfb_ms: 120, duration_ms: 800, upstream_model: 'alpha-upstream' } } });
    });

    await page.locator('input[aria-label="选择 alpha-model"]').check();
    await page.locator('input[aria-label="选择 beta-model"]').check();
    await page.locator('#btn-batch-test').click();

    const dialog = page.getByRole('dialog', { name: '批量模型测试（连通性）' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId(`batch-upstream-${KEY_ALPHA}`)).toContainText('上游模型');
    await expect(dialog.getByTestId(`batch-upstream-${KEY_ALPHA}`)).toContainText('alpha-model');
    await expect(dialog.getByTestId(`batch-aliases-${KEY_ALPHA}`)).toContainText('客户别名');
    await expect(dialog.getByTestId(`batch-aliases-${KEY_ALPHA}`)).toContainText('alpha-public');
    await expect(dialog.getByTestId(`batch-aliases-${KEY_BETA}`)).toContainText('beta-public');

    await dialog.getByLabel('并发数').selectOption('2');
    await dialog.getByLabel('单模型超时（秒）').fill('45');
    await dialog.getByRole('switch', { name: '流式响应' }).click();
    await dialog.getByTestId('batch-run').click();

    await expect(dialog.getByTestId(`batch-status-${KEY_ALPHA}`)).toContainText('通过');
    await expect(dialog.getByTestId(`batch-status-${KEY_BETA}`)).toContainText('失败');
    await expect(dialog.getByTestId(`batch-http-${KEY_BETA}`)).toContainText('HTTP 429');
    await expect(dialog.getByTestId(`batch-detail-${KEY_BETA}`)).toContainText('routing_cooldown');
    await expect(dialog.getByTestId(`batch-detail-${KEY_BETA}`)).toContainText('upstream cooldown active');
    await expect(dialog.getByTestId(`batch-http-${KEY_ALPHA}`)).toHaveCount(0);
    await expect(dialog.getByTestId('batch-stats')).toContainText('通过 1');
    await expect(dialog.getByTestId('batch-stats')).toContainText('失败 1');
    await expect(dialog.getByTestId('batch-progress')).toContainText('2/2 (100%)');
    await expect(dialog.getByTestId(`batch-detail-${KEY_ALPHA}`)).toContainText('HTTP 200 · TTFT 120ms · 800ms');

    const alphaCall = calls.find((c) => c.model === 'alpha-model');
    expect(alphaCall).toMatchObject({
      provider: 'openai_compatible',
      model: 'alpha-model',
      prompt: '你好',
      reasoning_effort: 'high',
      stream: false,
      protocol: 'chat_completions',
      timeout_secs: 45,
    });

    await dialog.getByTestId('batch-retry-failed').click();
    await expect(dialog.getByTestId(`batch-status-${KEY_BETA}`)).toContainText('通过');
    await expect(dialog.getByTestId('batch-stats')).toContainText('通过 2');
    await expect(dialog.getByTestId('batch-stats')).toContainText('失败 0');
    expect(calls.filter((c) => c.model === 'alpha-model')).toHaveLength(1);
    expect(calls.filter((c) => c.model === 'beta-model')).toHaveLength(2);
    await expect(dialog.getByTestId('batch-run')).toContainText('重新全部测试');

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('diagnostic timeout and retry never write model or alias state', async ({ page, pageErrors, isMobile }) => {
    test.skip(Boolean(isMobile), 'desktop project covers this flow');
    const view = await setup(page);
    let tests = 0;
    await page.route('**/api/models/test', (route) => {
      tests++;
      return route.fulfill({ json: { success: true, data: { ok: false, status: 504, error: 'upstream timeout' } } });
    });
    const stateWrites: unknown[] = [];
    const aliasWrites: unknown[] = [];
    await page.route('**/api/models/state', (route) => {
      stateWrites.push(route.request().postDataJSON());
      return route.fulfill({ json: { success: true, data: view } });
    });
    await page.route('**/api/models/alias/state', (route) => {
      aliasWrites.push(route.request().postDataJSON());
      return route.fulfill({ json: { success: true, data: view } });
    });
    await page.locator('input[aria-label="选择 beta-model"]').check();
    await page.locator('#btn-batch-test').click();
    const dialog = page.getByRole('dialog', { name: '批量模型测试（连通性）' });
    await expect(dialog.getByTestId('batch-diagnostic-scope')).toContainText('诊断结果不会更改模型或客户别名');
    await dialog.getByTestId('batch-run').click();
    await expect(dialog.getByTestId(`batch-status-${KEY_BETA}`)).toContainText('失败');
    await expect(dialog.getByTestId(`batch-http-${KEY_BETA}`)).toContainText('HTTP 504');
    await expect(dialog.getByTestId(`batch-detail-${KEY_BETA}`)).toContainText('upstream timeout');
    await expect(dialog.getByTestId('batch-disable-failed')).toHaveCount(0);
    await dialog.getByTestId('batch-retry-failed').click();
    await expect.poll(() => tests).toBe(2);
    await expect(dialog.getByTestId(`batch-status-${KEY_BETA}`)).toContainText('失败');
    expect(stateWrites).toEqual([]);
    expect(aliasWrites).toEqual([]);
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('abort marks unfinished rows as aborted and keeps completed results', async ({ page, pageErrors, isMobile }) => {
    test.skip(Boolean(isMobile), 'desktop project covers this flow');
    await setup(page);
    let releaseBeta!: () => void;
    const betaGate = new Promise<void>((resolve) => { releaseBeta = resolve; });
    await page.route('**/api/models/test', async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      if (body.model === 'beta-model') {
        await betaGate;
        try {
          await route.abort();
        } catch {
          // 客户端已中止请求
        }
        return;
      }
      return route.fulfill({ json: { success: true, data: { ok: true, ttfb_ms: 10, duration_ms: 20 } } });
    });

    await page.locator('input[aria-label="选择 alpha-model"]').check();
    await page.locator('input[aria-label="选择 beta-model"]').check();
    await page.locator('#btn-batch-test').click();
    const dialog = page.getByRole('dialog', { name: '批量模型测试（连通性）' });
    await dialog.getByTestId('batch-run').click();

    await expect(dialog.getByTestId(`batch-status-${KEY_ALPHA}`)).toContainText('通过');
    await expect(dialog.getByTestId(`batch-status-${KEY_BETA}`)).toContainText('测试中…');
    await dialog.getByTestId('batch-abort').click();
    releaseBeta();

    await expect(dialog.getByTestId(`batch-status-${KEY_BETA}`)).toContainText('已中止');
    await expect(dialog.getByTestId(`batch-status-${KEY_ALPHA}`)).toContainText('通过');
    await expect(dialog.getByTestId('batch-stats')).toContainText('已中止 1');
    await expect(dialog.getByTestId('batch-progress')).toContainText('1/2 (50%)');
    await expect(dialog.getByTestId('batch-abort')).toHaveCount(0);
    await expect(dialog.getByTestId('batch-run')).toContainText('重新全部测试');

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('filter changes keep selection and list hidden selected models', async ({ page, pageErrors, isMobile }) => {
    test.skip(Boolean(isMobile), 'desktop project covers this flow');
    await setup(page);
    await page.locator('input[aria-label="选择 alpha-model"]').check();
    await expect(page.locator('.mm-batch-chip')).toContainText('已选 1 个');

    await page.getByLabel('搜索模型').fill('beta');
    await expect(page.locator('input[aria-label="选择 alpha-model"]')).toHaveCount(0);
    await expect(page.locator('.mm-batch-chip')).toContainText('已选 1 个');
    await expect(page.getByTestId('batch-hidden-notice')).toContainText('alpha-model');

    // 表头全选只勾当前筛选结果（beta-model），不清掉隐藏的 alpha-model
    await page.locator('input[aria-label="全选"]').check();
    await expect(page.locator('input[aria-label="选择 beta-model"]')).toBeChecked();
    await expect(page.locator('.mm-batch-chip')).toContainText('已选 2 个');

    await page.getByLabel('搜索模型').fill('');
    await expect(page.locator('input[aria-label="选择 alpha-model"]')).toBeChecked();
    await expect(page.locator('input[aria-label="选择 beta-model"]')).toBeChecked();
    await expect(page.getByTestId('batch-hidden-notice')).toHaveCount(0);

    // 弹窗同样列出被当前筛选隐藏的已选模型
    await page.getByLabel('搜索模型').fill('beta');
    await page.locator('#btn-batch-test').click();
    const dialog = page.getByRole('dialog', { name: '批量模型测试（连通性）' });
    await expect(dialog.getByTestId('batch-hidden-warning')).toContainText('alpha-model');
    await expect(dialog.getByTestId(`batch-row-${KEY_ALPHA}`)).toContainText('当前筛选隐藏');

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('fingerprint: runs real endpoints, skips non-chat, and renders verdict + candidates', async ({ page, pageErrors, isMobile }) => {
    test.skip(Boolean(isMobile), 'desktop project covers this flow');
    await setup(page);
    await page.route('**/api/models/fingerprint/status', (route) =>
      route.fulfill({
        json: {
          status: { ready: true, model_count: 120, built_at: '2026-12-01' },
          sample_probe: 'probe',
        },
      }),
    );
    const testCalls: Array<Record<string, unknown>> = [];
    await page.route('**/api/models/test', (route) => {
      testCalls.push(route.request().postDataJSON() as Record<string, unknown>);
      return route.fulfill({ json: { success: true, data: { ok: true, reply: '1 2 3 4 5 6 7 8 9 10' } } });
    });
    await page.route('**/api/models/fingerprint/challenges', (route) =>
      route.fulfill({
        json: { challenges: [{ id: 'c1', expected_count: 10, lang: 'en', prompt: 'List 10 numbers' }] },
      }),
    );
    await page.route('**/api/models/fingerprint/analyze', (route) =>
      route.fulfill({
        json: {
          analysis: {
            verdict: 'match',
            prediction: 'gpt-4o',
            prediction_name: 'GPT-4o',
            probability: 0.93,
            summary: '指纹一致',
            results: [
              { model: 'gpt-4o', display_name: 'GPT-4o', relative_share: 0.8 },
              { model: 'claude', display_name: 'Claude', relative_share: 0.2 },
            ],
          },
          status: { ready: true, model_count: 120, built_at: '2026-12-01' },
        },
      }),
    );

    await page.locator('input[aria-label="选择 alpha-model"]').check();
    await page.locator('input[aria-label="选择 gamma-embed"]').check();
    await page.locator('#btn-batch-fingerprint').click();
    const dialog = page.getByRole('dialog', { name: '批量模型指纹检测' });
    await expect(dialog.getByTestId('batch-fp-bank-state')).toContainText('指纹库就绪');
    await dialog.getByTestId('batch-run').click();

    await expect(dialog.getByTestId(`batch-status-${KEY_ALPHA}`)).toContainText('指纹一致');
    await expect(dialog.getByTestId('batch-status-openai_compatible|gamma-embed')).toContainText('已跳过');
    await expect(dialog.getByTestId('batch-stats')).toContainText('一致 1');
    await expect(dialog.getByTestId('batch-stats')).toContainText('已跳过 1');
    await expect(dialog.getByTestId(`batch-status-${KEY_ALPHA}`).locator('..')).toContainText('93%');

    expect(testCalls).toHaveLength(1);
    expect(testCalls[0]).toMatchObject({
      provider: 'openai_compatible',
      model: 'alpha-model',
      prompt: 'List 10 numbers',
      stream: true,
      protocol: 'chat_completions',
      timeout_secs: 180,
    });

    await dialog.getByTestId(`batch-row-${KEY_ALPHA}`).click();
    const candidates = dialog.getByTestId(`batch-candidates-${KEY_ALPHA}`);
    await expect(candidates).toContainText('GPT-4o');
    await expect(candidates).toContainText('80%');
    await expect(candidates).toContainText('Claude');
    await expect(candidates).toContainText('20%');

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('fingerprint: 404 is shown explicitly and never faked', async ({ page, pageErrors, isMobile }) => {
    test.skip(Boolean(isMobile), 'desktop project covers this flow');
    await setup(page);
    await page.route('**/api/models/fingerprint/status', (route) =>
      route.fulfill({ status: 404, json: { success: false, error: 'not integrated' } }),
    );
    let challengeCalls = 0;
    let analyzeCalls = 0;
    let testCalls = 0;
    await page.route('**/api/models/fingerprint/challenges', (route) => {
      challengeCalls += 1;
      return route.fulfill({ status: 500, json: {} });
    });
    await page.route('**/api/models/fingerprint/analyze', (route) => {
      analyzeCalls += 1;
      return route.fulfill({ status: 500, json: {} });
    });
    await page.route('**/api/models/test', (route) => {
      testCalls += 1;
      return route.fulfill({ json: { success: true, data: { ok: true } } });
    });

    await page.locator('input[aria-label="选择 alpha-model"]').check();
    await page.locator('#btn-batch-fingerprint').click();
    const dialog = page.getByRole('dialog', { name: '批量模型指纹检测' });
    await expect(dialog.getByTestId('batch-fp-unavailable')).toContainText('后端尚未接入指纹检测接口（404）');
    await expect(dialog.getByTestId('batch-run')).toBeDisabled();
    expect(challengeCalls).toBe(0);
    expect(analyzeCalls).toBe(0);
    expect(testCalls).toBe(0);

    const unexpected = pageErrors.filter((e) => !/status of 404/.test(e));
    expect(unexpected, unexpected.join('\n')).toEqual([]);
  });

  test('narrow screen: batch dialog fits 390px viewport and stays operable', async ({ page, pageErrors, isMobile }) => {
    test.skip(Boolean(isMobile), 'narrow viewport explicitly covered in desktop project');
    await page.setViewportSize({ width: 390, height: 844 });
    await setup(page);
    await page.locator('input[aria-label="选择 alpha-model"]').check();
    await expect(page.locator('#btn-batch-test')).toBeVisible();
    await expect(page.locator('#btn-batch-fingerprint')).toBeVisible();
    await page.locator('#btn-batch-test').click();

    const dialog = page.getByRole('dialog', { name: '批量模型测试（连通性）' });
    await expect(dialog).toBeVisible();
    const panel = dialog.locator('.ui-modal-panel');
    const box = await panel.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    await expect(dialog.getByLabel('单模型超时（秒）')).toBeVisible();
    await expect(dialog.getByTestId(`batch-upstream-${KEY_ALPHA}`)).toBeVisible();
    await expect(dialog.getByTestId(`batch-aliases-${KEY_ALPHA}`)).toContainText('alpha-public');
    await expect(dialog.getByTestId('batch-run')).toBeVisible();
    await dialog.getByTestId('batch-close').click();
    await expect(dialog).toHaveCount(0);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});

test('server-side connectivity jobs require target confirmation and restore after reload', async ({ page, pageErrors }) => {
  let job: Record<string, unknown> | null = null;
  let starts = 0;
  let cancellations = 0;
  await page.route('**/api/models/test-jobs', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { success: true, data: { jobs: job ? [job] : [] } } });
    starts++;
    const body = route.request().postDataJSON();
    expect(body.items).toEqual([{ provider: 'openai_compatible', model: 'alpha-model' }]);
    expect(body.request_id).toMatch(/^[0-9a-f-]{36}$/);
    job = {
      id: 'server-1', phase: 'running', created_at_ms: Date.now(), deadline_at_ms: Date.now() + 120000,
      items: [{ ...body.items[0], status: 'running', channel_id: 'ch-1' }],
    };
    return route.fulfill({ json: { success: true, data: job } });
  });
  await page.route('**/api/models/test-jobs/server-1/cancel', async route => {
    cancellations++;
    job = { ...job, phase: 'stopping' };
    return route.fulfill({ json: { success: true, data: job } });
  });
  await setup(page);
  await page.getByLabel('选择 alpha-model', { exact: true }).check();
  await page.getByRole('button', { name: '服务端批测任务', exact: true }).click();
  let dialog = page.getByRole('dialog', { name: '服务端批测任务' });
  await dialog.getByRole('button', { name: '确认所选模型批测' }).click();
  await expect(dialog.getByTestId('server-test-review')).toContainText('openai_compatible / alpha-model');
  expect(starts).toBe(0);
  await dialog.getByRole('button', { name: '启动服务端批测' }).click();
  await expect(dialog.getByTestId('server-test-job')).toContainText('渠道 ch-1');
  await page.reload();
  await page.getByRole('button', { name: '服务端批测任务', exact: true }).click();
  dialog = page.getByRole('dialog', { name: '服务端批测任务' });
  await expect(dialog.getByTestId('server-test-job')).toContainText('alpha-model');
  await dialog.getByRole('button', { name: '停止后续测试' }).click();
  await expect(dialog.getByText('已请求停止后续测试，在途请求可能仍会完成。')).toBeVisible();
  expect(starts).toBe(1);
  expect(cancellations).toBe(1);
  expect(pageErrors, pageErrors.join('\n')).toEqual([]);
});
