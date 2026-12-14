import { test, expect, loginAsAdmin } from './fixtures';

/**
 * 路由回放 —— 功能级回归（#14 RouteReplay + #26 有界形状 + #31 契约对齐）。
 *
 * ┌─────────────────────────────────────────────────────────────────────────┐
 * │ 形状契约锚点（#31）：mock 必须按后端投影的**扁平形状**构造，             │
 * │ 防止「前端假定形状」假绿。字段清单与出处：                              │
 * │   handler: src/api/admin/logs.rs:692-716 handle_get_route_replay        │
 * │   字段:    src/log/mod.rs                                               │
 * │     candidate_channels: string[]      —— 只有渠道 id，无 name/provider   │
 * │     filtered_channels: {channel_id, reason}[]   (mod.rs:391)            │
 * │     selected_channel: string|null                                     │
 * │     attempts: number                 —— 计数！非逐次明细 (mod.rs:116)   │
 * │     phase: string                    (mod.rs:124)                       │
 * │     route_config: {strategy, sticky_enabled}|null  (mod.rs:401)         │
 * │     route_truncated: number                                            │
 * │     account_skips: {channel_id, skipped:{account_id,account_name,      │
 * │       reason}[], truncated}[]        (mod.rs:438)                       │
 * │ ── 逐次尝试明细（#32 落库，7de5d392）──                                 │
 * │   attempt_details: {index, channel_id, channel_name, provider,         │
 * │     account, model, stickyHit, startedAt, finishedAt, status, error,   │
 * │     notice}[]                        (mod.rs:491-515，serde camelCase) │
 * │   attempt_details_truncated: number  (mod.rs:145；上限 64，:480)        │
 * │   投影：logs.rs:719-720；开关关闭/旧日志不序列化该字段（mod.rs:2286）   │
 * │   → 前端形状守卫：缺省 = 整节不渲染；断言口径 details.length ≤ attempts │
 * │   且 index 连续 1..=n（be-fix 契约）。                                 │
 * │ 注意：无逐次尝试明细时「执行路径」整节不渲染。                         │
 * │ ── 日志列表（用例 4 的 mock 依据，同样钉死）──                          │
 * │   /api/logs/requests → {success, data: [...], total, page, size}       │
 * │   （src/api/admin/logs.rs:192-196；前端 Logs.tsx:185 读 Array.isArray  │
 * │   (res.data)——该对当前正确，勿改坏）                                   │
 * │   行内可见列：时间/状态/模型/渠道/用量/费用/耗时（Logs.tsx:775-808）—— │
 * │   l.id 只作 React key 不进 DOM（:750），定位行须用可见字段（模型/渠道）。│
 * └─────────────────────────────────────────────────────────────────────────┘
 *
 * 新端点用 page.route 层 mock，不动 static-server.mjs（桩文件属 fe-lists-fix 域）。
 */

const FLAT_SNAP = {
  success: true,
  data: {
    log_id: 77,
    request_id: 'req-77',
    model: 'gpt-4o',
    origin_model: 'gpt-4o-raw',
    created_at: 1762000000,
    status_code: 200,
    attempts: 2,
    phase: 'stream',
    candidate_channels: ['ch-1', 'ch-2', 'ch-3'],
    filtered_channels: [
      { channel_id: 'ch-9', reason: '断路器打开（连续失败 5 次）' },
    ],
    selected_channel: 'ch-2',
    route_config: { strategy: 'ranked', sticky_enabled: true },
    route_truncated: 3,
    account_skips: [
      {
        channel_id: 'ch-1',
        skipped: [
          { account_id: 'acc-1', account_name: '号一', reason: '余额不足' },
          { account_id: 'acc-2', account_name: '号二', reason: '冷却中' },
        ],
        truncated: 5,
      },
      {
        channel_id: 'ch-2',
        skipped: [{ account_id: 'acc-3', account_name: '号三', reason: '并发已满' }],
        truncated: 0,
      },
    ],
    // #32 逐次尝试明细（形状 = mod.rs:491-515 camelCase；index 连续 1..=2，
    // ≤ attempts 计数 2——be-fix 断言口径）
    attempt_details: [
      {
        index: 1, channel_id: 'ch-1', channel_name: '渠道一', provider: 'openai',
        account: '', model: 'gpt-4o-2024', stickyHit: false,
        startedAt: 1762000000, finishedAt: 1762000002, status: 502,
        error: '上游 502 Bad Gateway', notice: null,
      },
      {
        index: 2, channel_id: 'ch-2', channel_name: '渠道二', provider: 'openai',
        account: '', model: 'gpt-4o', stickyHit: true,
        startedAt: 1762000002, finishedAt: 1762000003, status: 200,
        error: null, notice: null,
      },
    ],
    attempt_details_truncated: 0,
  },
};

/** 打开「路由页 → 回放」并提交一个请求 ID 回放 */
async function openReplayPanel(page: import('@playwright/test').Page, requestId: string): Promise<void> {
  await loginAsAdmin(page);
  // 路由域已从「系统设置 → 路由」独立成页（#40）：/routing 单页多模式
  await page.goto('/routing?from=replay-test');
  // v1.0.65 起路由页 rail 用 button.rt-nav-item（不再是 role=tab）
  // v1.0.66 起「请求回放」提到顶部模式分段（.rt-mode-btn），不再是 rail 项
  await page.locator('.rt-mode-btn', { hasText: '请求回放' }).click();
  // 进入回放模式会**自动选中首条请求**（Routing.tsx 的 useEffect，对齐 A2A：
  // 打开回放的人几乎总是先看最近一次），且点击已选中项不会取消选中。
  // 用回放视图头部的「重新选择请求」按钮清空选中，回到回放面板再验证。
  await expect(page.locator('.rr-exec-reset')).toBeVisible({ timeout: 10_000 });
  await page.locator('.rr-exec-reset').click();
  await expect(page.locator('.rr-panel h2', { hasText: '路由回放' })).toBeVisible();
  await page.getByPlaceholder('粘贴请求日志里的请求 ID').fill(requestId);
  // rail 也有一个「回放」按钮，限定到回放面板内避免 strict mode 歧义
  await page.getByLabel('请求 ID', { exact: true }).press('Enter');
  await expect(page).toHaveURL((url) => url.searchParams.get('request') === requestId && url.searchParams.get('from') === 'replay-test');
}

test.describe('路由回放', () => {
  test('回放面板：扁平快照渲染（候选序/被跳过/逐账号分组/策略卡）', async ({ page, pageErrors }) => {
    await page.route('**/api/routing/replay/req-77*', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(FLAT_SNAP) }));
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (value: string) => { sessionStorage.setItem('copied-replay-url', value); } },
      });
    });
    await openReplayPanel(page, 'req-77');

    // v3.5.1 回放面板按 A2A routing-exec-* 重排（左右栏收起成单列段落），
    // 旧的 .rr-chips / .rr-metrics / .rr-ordered / .rr-blocked / .rr-kv 已不存在：
    //   头部 .rr-exec-head ｜ 改写 .rr-exec-rewrite ｜ 承载 .rr-exec-carrier
    //   执行耗时 .rr-timeline ｜ 选路情况 .rr-exec-table ｜ 当时配置 .rr-exec-definitions
    //   逐账号跳过 .rr-askip-group（AIGX 独有，保留）
    const root = page.locator('.rr-root');
    await expect(root).toBeVisible();

    // 头部：标题取 origin_model（改写前的客户端模型）+ 成功徽标 + HTTP 码 + 请求 ID
    await expect(root.locator('.rr-exec-title')).toHaveText('gpt-4o-raw');
    await expect(root.locator('.rr-exec-state')).toHaveText('成功');
    await expect(root.locator('.rr-exec-meta')).toContainText('HTTP 200');
    await expect(root.locator('.rr-exec-reqid')).toHaveText('req-77');

    await root.getByRole('button', { name: '复制回放链接' }).click();
    expect(await page.evaluate(() => sessionStorage.getItem('copied-replay-url')))
      .toBe(new URL('/routing?request=req-77', page.url()).href);

    // 清空有自己的历史条目；退回、刷新都能定位到同一条请求。
    await page.goBack();
    await expect(page.getByLabel('请求 ID', { exact: true })).toHaveValue('req-77');
    await page.goForward();
    await expect(root.locator('.rr-exec-reqid')).toHaveText('req-77');
    await page.reload();
    await expect(root.locator('.rr-exec-reqid')).toHaveText('req-77');

    const summary = root.getByRole('region', { name: '历史请求摘要' });
    await expect(summary).toContainText('第 1 次：渠道一 失败（HTTP 502）');
    await expect(summary).toContainText('最终渠道：渠道二');
    await expect(summary).toContainText('请求结果：成功');
    await expect(summary).toContainText('不按当前配置推断');
    const disclosure = root.getByText('查看已保存的路由明细', { exact: true });
    await expect(root.locator('.rr-timeline')).toBeHidden();
    await disclosure.focus();
    await disclosure.press('Enter');
    await expect(root.locator('.rr-exec-section-note', { hasText: '最后一条已记录尝试耗时' })).toBeVisible();
    await expect(root.locator('.rr-exec-section-note', { hasText: '最后一条已记录尝试耗时' })).toContainText('1.0s');

    // 模型改写段：origin_model ≠ model 才渲染
    const rewrite = root.locator('.rr-exec-rewrite');
    await expect(rewrite).toBeVisible();
    await expect(rewrite.locator('.rr-exec-node').nth(0)).toContainText('gpt-4o-raw');
    await expect(rewrite.locator('.rr-exec-node.is-accent')).toContainText('gpt-4o');

    // 最终承载：扁平形状只有 id → 显示 id（selected_channel=ch-2）
    const carrier = root.locator('.rr-exec-carrier');
    await expect(carrier.locator('.rr-exec-label')).toHaveText('最终承载');
    await expect(carrier.locator('.rr-exec-carrier-name')).toHaveText('ch-2');
    // ch-2 既不在 filtered、明细也没记错误 → 承载段不带失败原因标记
    await expect(carrier).not.toHaveAttribute('data-failed', '');

    // 执行耗时时间线（#32）：请求进入 + 2 次尝试；details.length(2) ≤ attempts 计数(2)
    const steps = root.locator('.rr-timeline .rr-step');
    await expect(steps).toHaveCount(3);
    await expect(root.locator('.rr-timeline').getByText('请求进入')).toBeVisible();
    const failedStep = root.locator('.rr-timeline .rr-step-failed');
    await expect(failedStep).toHaveCount(1);
    await expect(failedStep).toContainText('渠道一');
    await expect(failedStep).toContainText('502');
    await expect(failedStep).toContainText('上游 502 Bad Gateway');
    // 成功步：粘滞命中徽章 + 耗时（finishedAt-startedAt = 1s）+ 上游模型
    const okStep = steps.nth(2);
    await expect(okStep).toContainText('渠道二');
    await expect(okStep).toContainText('粘滞命中');
    await expect(okStep).toContainText('1.0s');
    await expect(okStep).toContainText('上游模型 gpt-4o');
    // attempt_details_truncated=0 → 无「尝试明细超过记录上限」提示
    await expect(page.locator('.rr-note', { hasText: '尝试明细超过记录上限' })).toHaveCount(0);

    // 选路情况表：候选序（逐行 账号/本次状态/原因）+ 被跳过渠道（未参与）
    await expect(root.locator('.rr-exec-section-head h4', { hasText: '选路情况' })).toBeVisible();
    await expect(root.locator('.rr-exec-section-note', { hasText: '已保存 3 个候选 · 1 个已过滤渠道' })).toBeVisible();
    const routeTable = root.locator('.rr-exec-table').first();
    await expect(routeTable).toBeVisible();
    // 表头行除外：3 个候选 + 1 个被跳过
    const rows = routeTable.locator('.rr-exec-row:not(.is-heading)');
    await expect(rows).toHaveCount(4);
    // 候选顺序即保存时的顺序：ch-1 → ch-2 → ch-3
    await expect(rows.nth(0)).toContainText('ch-1');
    await expect(rows.nth(1)).toContainText('ch-2');
    await expect(rows.nth(2)).toContainText('ch-3');
    // 本次状态三档：尝试失败 / 已尝试 / 未记录尝试
    await expect(rows.nth(0)).toContainText('尝试失败');
    await expect(rows.nth(0).locator('[data-tone="bad"]')).toHaveCount(1);
    await expect(rows.nth(1)).toContainText('已尝试');
    await expect(rows.nth(2)).toContainText('未记录尝试');
    // 被跳过渠道：id + 未参与 + 原因原文
    const blockedRow = rows.nth(3);
    await expect(blockedRow).toContainText('ch-9');
    await expect(blockedRow).toContainText('未参与');
    await expect(blockedRow.locator('.rr-exec-reason')).toHaveText('断路器打开（连续失败 5 次）');
    // 截断提示（route_truncated=3）
    await expect(root.locator('.rr-note', { hasText: '候选明细超过记录上限' })).toContainText('3');

    // 当时配置（route_config）：选路方式 / 会话粘滞
    const cfg = root.locator('.rr-exec-definitions');
    await expect(cfg).toContainText('选路方式');
    await expect(cfg).toContainText('多因子调度');
    await expect(cfg).toContainText('会话粘滞');
    await expect(cfg).toContainText('启用');

    // 逐账号跳过分组（#26）：按渠道折叠 + 截断计数；展开第一组可见账号与原因
    const groups = root.locator('.rr-askip-group');
    await expect(groups).toHaveCount(2);
    const g0 = groups.nth(0);
    await expect(g0.locator('summary')).toContainText('ch-1');
    await expect(g0.locator('summary')).toContainText('还有 5 条未记录');
    await g0.locator('summary').click();
    await expect(g0).toContainText('余额不足');
    await expect(g0).toContainText('冷却中');

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('回放面板：无回放字段空态（旧记录）', async ({ page, pageErrors }) => {
    // 旧记录/开关关闭：后端投影全部缺省（空数组/null）——与真实缺省形状一致
    await page.route('**/api/routing/replay/req-empty*', (r) =>
      r.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: {
            log_id: 1, request_id: 'req-empty', model: 'gpt-4o',
            attempts: 1, phase: 'forward',
            candidate_channels: [], filtered_channels: [],
            selected_channel: null, route_config: null,
            route_truncated: 0, account_skips: [],
          },
        }),
      }));
    await openReplayPanel(page, 'req-empty');
    // rr-panel 域内断言：RouteSticky 的空态同时挂载在相邻卡片，不能裸查 .rr-degraded 全局唯一性以外的语义——这里直接限定面板域
    await expect(page.locator('.rt-replay-main .rr-degraded')).toContainText('该请求没有保存选路快照');
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('回放面板：找不到请求时显示历史空态', async ({ page, pageErrors }) => {
    await page.route('**/api/routing/replay/req-404*', (r) =>
      r.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ success: false, error: 'not found' }) }));
    await openReplayPanel(page, 'req-404');
    // 限定在回放面板卡片内断言（RouteSticky 的 EmptyState 兄弟挂载，避免 strict 歧义）
    await expect(page.locator('.rt-replay-main .empty-state').first()).toContainText('未找到此请求的历史记录');
    // 本用例**故意**让端点返回 404，浏览器必然记录一条
    // `console: Failed to load resource: ... 404`（fixtures.ts:72-74 收 console error）。
    // 「自己制造 404 又要求零报错」是自相矛盾的断言，所以只排除这一条预期内的
    // 404 噪声，其余任何 console/page error 仍然拦截。
    const unexpected = pageErrors.filter((e) => !/404/.test(e));
    expect(unexpected, unexpected.join('\n')).toEqual([]);
  });

  test('日志详情：路由回放 Tab 渲染逐账号跳过分组（#26 形状）', async ({ page, pageErrors }) => {
    // 覆盖请求日志列表：一行带 account_skips / route_truncated（其余字段对齐桩形状）
    await page.route('**/api/logs/requests**', (r) =>
      r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: [{
            id: 'log-77',
            created_at: 1762000000,
            user_id: 'u-admin',
            user_email: 'admin@aigx.local',
            model: 'gpt-4o',
            channel_name: '渠道二',
            channel_id: 'ch-2',
            input_tokens: 10,
            output_tokens: 5,
            cost: 1,
            latency_ms: 120,
            status_code: 200,
            candidate_channels: ['ch-1', 'ch-2'],
            filtered_channels: [{ channel_id: 'ch-9', reason: '熔断打开' }],
            account_skips: [
              {
                channel_id: 'ch-1',
                skipped: [{ account_id: 'acc-1', account_name: '号一', reason: '余额不足' }],
                truncated: 2,
              },
            ],
            route_truncated: 1,
            selected_channel: 'ch-2',
          }],
          total: 1,
          page: 1,
          size: 20,
        }),
      }));
    await loginAsAdmin(page);
    await page.goto('/logs');
    // 打开详情：按「可见字段」定位行——表格不渲染 l.id（只作 React key，
    // Logs.tsx:750），行内可见文本是时间/状态/模型/渠道/用量/费用/耗时
    const row = page.locator('tbody tr').filter({ hasText: 'gpt-4o' }).first();
    // 点**模型列**而不是首列：`Logs.tsx:815` 的详情开关挂在 `<tr onClick>`，
    // 而 `Logs.tsx:820` 对首列（勾选框）`td` 做了 `stopPropagation`
    // ——点 `td.first()` 只会切换选中、永远不开详情弹窗（原断言因此超时）。
    await row.getByText('gpt-4o').click();
    await expect(page.locator('.log-detail-modal')).toBeVisible({ timeout: 10_000 });
    await page.locator('.log-detail-tabs button', { hasText: '路由回放' }).click();

    // 基础字段仍在：候选 chips + 被过滤原因
    await expect(page.locator('.log-detail-route')).toContainText('熔断打开');
    // 逐账号跳过分组（形状守卫：无字段的老日志不渲染该节）
    const groups = page.locator('.log-detail-modal .rr-askip-group');
    await expect(groups).toHaveCount(1);
    await expect(groups.first().locator('summary')).toContainText('ch-1');
    await expect(groups.first().locator('summary')).toContainText('还有 2 条未记录');
    await groups.first().locator('summary').click();
    await expect(groups.first()).toContainText('余额不足');

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});

test('admin log details open the exact first-party replay', async ({ page }) => {
  await loginAsAdmin(page);
  const rows = [{ id: 240, request_id: 'req-77', model: 'replay-fixture-model', status_code: 200,
    created_at: 1762000000, latency_ms: 1000, input_tokens: 25, output_tokens: 50, cost: 42 }];
  await page.route('**/api/logs/requests?*', (route) =>
    route.fulfill({ json: { success: true, total: 1, data: rows } }));
  await page.route('**/api/routing/replay/req-77*', (route) => route.fulfill({ json: FLAT_SNAP }));
  await page.goto('/logs');
  await expect(page.getByRole('row').filter({ hasText: 'replay-fixture-model' })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  const detail = page.locator('.ui-drawer-panel');
  const replay = detail.getByRole('link', { name: '查看完整路由回放' });
  await expect(replay).toHaveAttribute('href', '/routing?request=req-77');
  const requested = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/routing/replay/req-77');
  await replay.click();
  await requested;
  await expect(page).toHaveURL(/\/routing\?request=req-77(?:&|$)/);
});
