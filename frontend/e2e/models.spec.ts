import { test, expect, loginAsAdmin, loginAsUser } from './fixtures';

/**
 * 模型管理页 —— 功能级回归。
 *
 * 覆盖「渠道 + 账号池模型合流」这个核心改造（Agent2API 同款信息架构）：
 * - 左栏按 provider 分组与计数（monogram 图标）
 * - 聚合视图分组带 + 组内折叠
 * - 来源徽标区分渠道 / 账号
 * - 启停开关可点且请求打到 /api/models/state
 * - 未定价模型高亮 + 头部统计
 * - 搜索与状态筛选真的过滤行
 * - 操作列「测试」打开模型测试弹窗，结果按来源分块渲染
 */

/** 数据行（排除分组带 / 展开折叠行） */
const dataRows = (page: import('@playwright/test').Page) =>
  page.locator('.mm-table tbody tr:not(.mm-tr-group):not(.mm-tr-more)');

async function openProviders(page: import('@playwright/test').Page) {
  const toggle = page.locator('.mm-rail-toggle');
  await expect(toggle).toBeAttached();
  if (await toggle.isVisible() && await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
}

test.describe('模型管理', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/model-manage');
    await expect(page.locator('h1')).toContainText('模型管理');
  });

  test('左栏分两段：供应商 / 自定义提供商（账号池分段已随账号池下线删除）', async ({ page, pageErrors }) => {
    const rail = page.locator('.mm-rail');
    await expect(rail).toBeVisible();
    if (page.viewportSize()!.width <= 900) {
      await expect(rail.locator('.mm-rail-options')).toBeHidden();
      await expect(page.locator('.mm-search input').first()).toBeVisible();
      await expect(page.locator('.mm-filters')).toBeHidden();
    }
    await openProviders(page);
    await expect(rail.locator('.mm-rail-item').first()).toBeVisible();

    // 两个分段标题都在；账号池提供商分段已随账号池功能下线删除
    await expect(rail).toContainText('供应商');
    await expect(rail).toContainText('自定义提供商');
    await expect(rail).not.toContainText('账号池提供商');

    // 「全部」+ 两个渠道供应商（mock 里 ch-1 lxchat-glm / ch-2 backup-channel）
    await expect(rail).toContainText('lxchat-glm');
    await expect(rail).toContainText('backup-channel');
    // account 型 provider 不进左栏（账号池已下线）
    await expect(rail).not.toContainText('WorkBuddy 国内版');

    // 「全部」+ 2 家渠道各一枚 monogram 图标
    await expect(rail.locator('.mm-mono')).toHaveCount(3);
    // 自定义提供商暂为空 → 有提示文案
    await expect(rail.locator('.mm-rail-empty')).toHaveCount(1);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('点渠道供应商只显示该渠道的模型', async ({ page, pageErrors }) => {
    // lxchat-glm 只承载 glm-4.7-flash
    await openProviders(page);
    await page.locator('.mm-rail-item', { hasText: 'lxchat-glm' }).click();
    await expect(dataRows(page)).toHaveCount(1);
    await expect(page.locator('.mm-table')).toContainText('glm-4.7-flash');
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('聚合视图按提供商分组，数据行与来源徽标正确', async ({ page, pageErrors }) => {
    // 「全部」视图 = 分组模式：2 个分组带（openai_compatible / workbuddy）
    await expect(page.locator('.mm-tr-group')).toHaveCount(2);
    await expect(dataRows(page)).toHaveCount(3);

    // 来源列展示「清单来源」三态（manual/remote/builtin），承载方（渠道/账号名）收进 title
    const glmRow = dataRows(page).filter({ hasText: 'glm-4.7-flash' });
    await expect(glmRow.locator('.mm-c-source .mm-src-tag')).toContainText('内置');
    const wbRow = dataRows(page).filter({ hasText: 'wb-coder' });
    await expect(wbRow.locator('.mm-c-source .mm-src-tag')).toContainText('远程');
    // 承载方名称仍在 title 里（渠道 lxchat-glm / 账号 workbuddy-1）
    await expect(glmRow.locator('.mm-c-source')).toHaveAttribute('title', /lxchat-glm/);
    await expect(wbRow.locator('.mm-c-source')).toHaveAttribute('title', /workbuddy-1/);

    // 未定价模型显示占位。注意 `.mm-price-empty` 这个类现在被三处复用
    // （倍率列空读数 / 可见性列无判据 / 计价列未定价），全局计数会被无关格子
    // 抬高，所以按列限定到计价格。
    const unpricedRow = dataRows(page).filter({ hasText: 'unpriced-model' });
    await expect(unpricedRow.locator('.mm-c-price .mm-price-empty')).toHaveCount(1);
    await expect(unpricedRow).toContainText('未定价');
    // 已定价的行不该有该占位
    await expect(
      dataRows(page).filter({ hasText: 'glm-4.7-flash' }).locator('.mm-c-price .mm-price-empty'),
    ).toHaveCount(0);

    // 已定价模型显示输入/输出价
    await expect(dataRows(page).filter({ hasText: 'glm-4.7-flash' })).toContainText('0.001');

    // 头部统计行（对齐 Agent2API mm-meta：总数 / 已启用 / 有映射 / 未定价）
    await expect(page.locator('.mm-titlebar .mm-meta')).toContainText('3');
    await expect(page.locator('.mm-titlebar .mm-meta')).toContainText('已启用');
    await expect(page.locator('.mm-titlebar .mm-meta')).toContainText('有映射');

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('点击左栏分组只显示该组模型', async ({ page, pageErrors }) => {
    // backup-channel 是 unpriced-model 的唯一归属渠道（account 型 provider 已不进左栏）
    await openProviders(page);
    await page.locator('.mm-rail-item', { hasText: 'backup-channel' }).click();
    await expect(dataRows(page)).toHaveCount(1);
    await expect(page.locator('.mm-table')).toContainText('unpriced-model');

    await openProviders(page);
    await page.locator('.mm-rail-item', { hasText: '全部' }).click();
    await expect(dataRows(page)).toHaveCount(3);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('搜索过滤模型行', async ({ page, pageErrors }) => {
    const search = page.locator('.mm-search input.form-input').first();
    await search.fill('glm');
    await expect(dataRows(page)).toHaveCount(1);
    await expect(page.locator('.mm-table')).toContainText('glm-4.7-flash');

    await search.fill('不存在的模型');
    // 无匹配：显示空态，无数据行
    await expect(dataRows(page)).toHaveCount(0);

    await search.fill('');
    await expect(dataRows(page)).toHaveCount(3);
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('状态筛选「有映射」只显示带别名的行', async ({ page, pageErrors }) => {
    if (page.viewportSize()!.width <= 900) await page.locator('.filter-disclosure-toggle').first().click();
    await page.locator('.mm-seg-btn', { hasText: '有映射' }).click();
    await expect(dataRows(page)).toHaveCount(1);
    await expect(page.locator('.mm-table')).toContainText('unpriced-model');
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('无「启用」列；「映射」列首颗是默认绑定开关，切换打到 /api/models/state', async ({ page, pageErrors }) => {
    const stateCalls: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/api/models/state')) stateCalls.push(r.method());
    });

    // SPEC-1.0.46 §4.1 / §6.1：启用列已删（表头与单元格都不该有）
    await expect(page.locator('.mm-h-enable')).toHaveCount(0);
    await expect(page.locator('.mm-c-enable')).toHaveCount(0);
    await expect(page.locator('.mm-table thead')).not.toContainText('启用');

    const row = dataRows(page).filter({ hasText: 'glm-4.7-flash' });
    const cell = row.locator('.mm-alias-cell');
    // 映射列首颗 = 默认绑定 chip（id→id 自映射），带独立开关
    const binding = cell.locator('.mm-alias').first();
    await expect(binding).toHaveClass(/mm-binding-default/);
    await expect(binding).toContainText(/glm-4\.7-flash\s*→\s*glm-4\.7-flash/);
    await expect(binding.locator('.mm-alias-switch')).toBeVisible();

    await binding.locator('.mm-alias-switch').click();

    await expect.poll(() => stateCalls.length, { timeout: 5000 }).toBeGreaterThan(0);
    expect(stateCalls[0]).toBe('POST');
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('映射列：默认绑定 chip 常驻 + 真别名 chips（开关可切、关闭态划线、行内 + 映射入口）', async ({ page, pageErrors }) => {
    const aliasCalls: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/api/models/alias')) aliasCalls.push(r.url());
    });

    const row = dataRows(page).filter({ hasText: 'unpriced-model' });
    const cell = row.locator('.mm-alias-cell');
    await expect(cell).toBeVisible();

    // 映射列 = 首颗默认绑定 chip（mm-binding-default，常驻）+ 两条真别名。
    // identity 提示 chip 已随默认绑定上线移除（SPEC §4.2），不再单独断言。
    const chips = cell.locator('.mm-alias');
    await expect(chips).toHaveCount(3);
    const binding = chips.first();
    await expect(binding).toHaveClass(/mm-binding-default/);
    await expect(binding).toContainText(/unpriced-model\s*→\s*unpriced-model/);
    await expect(binding.locator('.mm-binding-default-tag')).toContainText('默认');

    // 关闭态划线只命中 alias-off（默认绑定开着，不算 is-off）
    await expect(cell.locator('.mm-alias.is-off')).toHaveCount(1);
    await expect(cell.locator('.mm-alias.is-off')).toContainText('alias-off');

    // 真别名 chip 都有开关，且目标模型名可见（不再只在 tooltip 里）
    const freeChip = cell.locator('.mm-alias', { hasText: 'alias-free' });
    await expect(freeChip).toContainText(/alias-free\s*→\s*unpriced-model/);
    await expect(cell.locator('.mm-alias.is-off', { hasText: 'alias-off' })).toContainText(
      /alias-off\s*→\s*unpriced-model/,
    );

    // 行内「+ 映射」入口存在
    await expect(cell.locator('.mm-alias-add')).toBeVisible();

    // 切真别名开关（第二颗 = alias-free）→ 打到 /api/models/alias/state
    await chips.nth(1).getByRole('switch').click();
    await expect
      .poll(() => aliasCalls.filter((u) => u.includes('/alias/state')).length, { timeout: 5000 })
      .toBeGreaterThan(0);

    // 点「+ 映射」打开弹窗，且带实时预览区
    await cell.locator('.mm-alias-add').click();
    const modal = page.locator('.modal-overlay .modal, .ui-modal-overlay .ui-modal-panel').first();
    await expect(modal).toBeVisible();
    const preview = modal.locator('.mm-alias-preview:not(.mm-alias-impact .mm-alias-preview)');
    await expect(preview).toBeVisible();
    // 弹窗默认把本行模型填进「转发到上游模型」（Combobox 的输入框）
    await expect(modal.locator('.cb-input').first()).toHaveValue('unpriced-model');
    // 填上对外名后，预览立刻显示完整链路
    await modal.locator('input.form-input').first().fill('alias-new');
    await expect(preview).toContainText('alias-new');
    await expect(preview).toContainText('unpriced-model');
    const impact = modal.getByRole('region', { name: '映射保存前核对' });
    await expect(impact).toContainText('拟保存');
    await expect(impact).toContainText('alias-new');
    await expect(impact).toContainText('售价状态未知');

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('默认绑定关掉 → 行压淡；行还有别名开着时**不**压淡（A2A 口径）', async ({ page, pageErrors }) => {
    // 自建视图：solo-model 无别名（关默认绑定即整行失活）；
    // mapped-model 默认绑定 + keep-alias 开着（关默认绑定后行仍生效）。
    const view = {
      providers: [{ id: 'openai_compatible', label: 'OpenAI 兼容', total: 2, enabled: 2, account: false }],
      models: [
        {
          provider: 'openai_compatible', provider_label: 'OpenAI 兼容', id: 'solo-model',
          enabled: true, default_enabled: true,
          sources: [{ kind: 'channel', channel_id: 'ch-1', name: 'lxchat-glm' }],
          owned_by: 'aigx', context_length: null, capabilities: [], price: null, model_ratio: 1,
          aliases: [], alias_entries: [],
        },
        {
          provider: 'openai_compatible', provider_label: 'OpenAI 兼容', id: 'mapped-model',
          enabled: true, default_enabled: true,
          sources: [{ kind: 'channel', channel_id: 'ch-1', name: 'lxchat-glm' }],
          owned_by: 'aigx', context_length: null, capabilities: [], price: null, model_ratio: 1,
          aliases: ['keep-alias'],
          alias_entries: [{ alias: 'keep-alias', target: 'mapped-model', enabled: true }],
        },
      ],
      mappings: { 'keep-alias': 'mapped-model' },
      // 悬空映射：ass alias-dangling 指向 gone-model（不在 models 清单里）。
      // 用例「悬空映射提醒区」断言的就是这一区，之前桩里没有这两条数据，
      // `.mm-dangling` 恒不渲染 —— 该用例此前一直因「缺桩」而红。
      // 形状照后端 `ManageView.dangling`（逐条数组）给。
      dangling: [{ alias: 'alias-dangling', target: 'gone-model', provider: 'openai_compatible' }],
      unpriced: 2,
    };
    const recompute = () => {
      for (const p of view.providers) {
        p.enabled = view.models.filter((m) => m.provider === p.id && m.enabled).length;
      }
    };
    await page.route('**/api/models/manage', (r) =>
      r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: view }) }),
    );
    // 回写：POST /api/models/state 改 default_enabled，并按 §2.1 重算派生 enabled
    await page.route('**/api/models/state', (r) => {
      const b = r.request().postDataJSON() as { provider?: string; id?: string; enabled?: boolean };
      const m = view.models.find((x) => x.provider === b.provider && x.id === b.id);
      if (m) {
        m.default_enabled = !!b.enabled;
        m.enabled = m.default_enabled || (m.alias_entries ?? []).some((e) => e.enabled);
        recompute();
      }
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: view }) });
    });

    await page.goto('/model-manage');
    await expect(page.locator('h1')).toContainText('模型管理');

    const solo = dataRows(page).filter({ hasText: 'solo-model' });
    const mapped = dataRows(page).filter({ hasText: 'mapped-model' });
    await expect(solo).toHaveCount(1);
    await expect(mapped).toHaveCount(1);
    // 初始都生效（默认绑定开着）
    await expect(solo).not.toHaveClass(/mm-off/);
    await expect(mapped).not.toHaveClass(/mm-off/);

    // 关掉 solo-model 的默认绑定 → 无别名兜底 → 整行压淡
    await solo.locator('.mm-binding-default .mm-alias-switch').click();
    await expect(solo).toHaveClass(/mm-off/);

    // 关掉 mapped-model 的默认绑定 → keep-alias 仍开着 → **不**压淡
    await mapped.locator('.mm-binding-default .mm-alias-switch').click();
    await expect(mapped).not.toHaveClass(/mm-off/);
    // 默认绑定 chip 自身进入 is-off 态
    await expect(mapped.locator('.mm-binding-default')).toHaveClass(/is-off/);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('模型精确链接优先于历史供应商筛选，不匹配部分 ID', async ({ page }) => {
    await openProviders(page);
    await page.locator('.mm-rail-item', { hasText: 'backup-channel' }).click();
    await expect(dataRows(page)).toContainText('unpriced-model');
    await page.goto('/model-manage?model=glm-4.7-flash');
    await expect(page.getByRole('textbox', { name: '搜索模型' })).toHaveValue('glm-4.7-flash');
    await expect(dataRows(page)).toHaveCount(1);
    await expect(dataRows(page)).toContainText('glm-4.7-flash');

    await page.goto('/model-manage?model=glm-4.7');
    await expect(page.getByRole('textbox', { name: '搜索模型' })).toHaveValue('glm-4.7');
    await expect(page.getByText('没有匹配「glm-4.7」的模型')).toBeVisible();
    await expect(dataRows(page)).toHaveCount(0);
  });

  test('从渠道跳转后，获取模型跟随当前供应商，不会重新聚焦原渠道', async ({ page }) => {
    // Remember a different sidebar selection before following the provider link.
    await openProviders(page);
    await page.locator('.mm-rail-item', { hasText: 'backup-channel' }).click();
    await expect(dataRows(page)).toContainText('unpriced-model');

    await page.goto('/model-manage?channel_id=ch-1');
    await expect(page.locator('.mm-title-name')).toHaveText('lxchat-glm');
    await expect(dataRows(page)).toContainText('glm-4.7-flash');
    await page.getByRole('button', { name: '获取模型', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const reviewButton = () => dialog.locator('.mm-fetch-row').first()
      .getByRole('button', { name: '查看发现结果' });
    await expect(dialog.locator('.mm-fetch-row').first()).toContainText('lxchat-glm');
    await expect(reviewButton()).toHaveAttribute('aria-expanded', 'true');
    await dialog.getByRole('button', { name: '关闭', exact: true }).last().click();

    await openProviders(page);
    await page.locator('.mm-rail-item', { hasText: 'backup-channel' }).click();
    await expect(dataRows(page)).toContainText('unpriced-model');
    await page.getByRole('button', { name: '获取模型', exact: true }).click();
    // Catalog and channel fixtures differ in labels but share the saved ch-2 ID.
    await expect(dialog.locator('.mm-fetch-row').first()).toContainText('cf-free-gateway');
    await expect(reviewButton()).toHaveAttribute('aria-expanded', 'true');
  });

  test('「获取模型」：只更新发现记录，选中后才单独添加模型', async ({
    page,
    pageErrors,
  }) => {
    // The existing saved channel supplies credentials and endpoint. Fetch does not change routing.
    const bodies: Array<Record<string, unknown>> = [];
    await page.route('**/api/channels/fetch_models', (r) => {
      bodies.push(r.request().postDataJSON() as Record<string, unknown>);
      return r.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: { models: ['glm-4.7-flash', 'glm-4-plus'], removed_mappings: 0 } }),
      });
    });

    const updates: unknown[] = [];
    await page.route('**/api/channels/ch-4', (r) => {
      updates.push(r.request().postDataJSON());
      return r.fulfill({ json: { success: true, data: {
        id: 'ch-4', name: 'legacy-zero-interval', channel_type: 'openai_compatible',
        models: ['gpt-4o-mini', 'glm-4-plus'], discovered_models: ['glm-4.7-flash', 'glm-4-plus'],
      } } });
    });

    await page.getByRole('button', { name: '获取模型' }).click();
    const modal = page.locator('.modal-overlay .modal, .ui-modal-overlay .ui-modal-panel').first();
    await expect(modal).toBeVisible();
    await expect(modal.locator('h3, h2')).toContainText('获取模型');

    // ch-4 legacy-zero-interval（启用 + 唯一名）→ 点它的「拉取」
    const fetchRow = modal.locator('.mm-fetch-row', { hasText: 'legacy-zero-interval' });
    await expect(fetchRow).toBeVisible();
    await fetchRow.getByRole('button', { name: '拉取' }).click();

    await expect.poll(() => bodies.length, { timeout: 5000 }).toBeGreaterThan(0);
    const body = bodies[bodies.length - 1];
    expect(body).toEqual({ channel_id: 'ch-4', cleanup: false });
    await expect(fetchRow.locator('.mm-badge-ok')).toContainText('已拉取');
    await expect(fetchRow).toContainText('已发现但未加入白名单');
    expect(updates).toEqual([]);

    const picker = fetchRow.getByPlaceholder('搜索上游发现的模型');
    await picker.fill('glm-4-plus');
    await picker.press('Enter');
    await fetchRow.getByRole('button', { name: '加入渠道白名单', exact: true }).click();
    await expect.poll(() => updates).toEqual([{ add_discovered_model: 'glm-4-plus' }]);
    await expect(fetchRow).toContainText('白名单 2');

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  for (const lastMode of ['disable_channel', 'allow_automatic'] as const) {
    test(`渠道白名单支持移除，最后一项必须明确选择 ${lastMode}`, async ({ page, pageErrors }) => {
      const channel = {
        id: 'allowlist-fixture', name: 'allowlist-fixture', channel_type: 'openai_compatible',
        status: 'enabled', models: ['first-model', 'last-model'], discovered_models: ['first-model', 'last-model', 'another-model'],
      };
      const edits: unknown[] = [];
      await page.route('**/api/channels**', async route => {
        const req = route.request();
        const path = new URL(req.url()).pathname;
        if (path === '/api/channels' && req.method() === 'GET') {
          return route.fulfill({ json: { success: true, data: [channel] } });
        }
        if (path === '/api/channels/allowlist-fixture' && req.method() === 'PATCH') {
          const body = req.postDataJSON();
          edits.push(body);
          if (body.remove_allowlist_model.on_empty === 'disable_channel') channel.status = 'disabled';
          channel.models = channel.models.filter(id => id !== body.remove_allowlist_model.model);
          return route.fulfill({ json: { success: true, data: channel } });
        }
        return route.fallback();
      });

      await page.getByRole('button', { name: '获取模型', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '获取模型', exact: true });
      const row = dialog.locator('.mm-fetch-row', { hasText: channel.name });
      await row.getByRole('button', { name: '查看发现结果' }).click();
      const list = row.getByRole('region', { name: '当前渠道白名单' });
      await expect(list.getByText('first-model', { exact: true })).toBeVisible();
      await list.getByRole('button', { name: '移除 first-model' }).click();
      const confirmRemove = page.getByRole('dialog', { name: '移出渠道白名单' });
      await expect(confirmRemove).toBeVisible();
      expect(edits).toEqual([]);
      await confirmRemove.getByRole('button', { name: '移除模型', exact: true }).click();
      await expect(list.getByText('first-model', { exact: true })).toHaveCount(0);
      await expect(list.getByText('last-model', { exact: true })).toBeVisible();
      await expect(list.getByRole('button', { name: '移除 last-model' })).toHaveCount(0);
      expect(edits).toEqual([{ remove_allowlist_model: { model: 'first-model', on_empty: 'refuse' } }]);

      const label = lastMode === 'disable_channel' ? '停用并清空' : '改用自动发现';
      const title = lastMode === 'disable_channel' ? '清空白名单并停用渠道' : '改用自动发现';
      const lastAction = list.getByRole('button', { name: label, exact: true });
      const confirmLast = page.getByRole('dialog', { name: title, exact: true });
      await lastAction.click();
      await confirmLast.getByRole('button', { name: '取消', exact: true }).click();
      await expect(confirmLast).toHaveCount(0);
      expect(edits).toHaveLength(1);
      await lastAction.click();
      await confirmLast.getByRole('button', { name: label, exact: true }).click();
      await expect(list).toHaveCount(0);
      await expect(row).toContainText(lastMode === 'disable_channel' ? '该渠道已停用' : '此渠道没有显式白名单');
      expect(edits[1]).toEqual({ remove_allowlist_model: { model: 'last-model', on_empty: lastMode } });
      expect(edits).toHaveLength(2);
      expect(pageErrors, pageErrors.join('\n')).toEqual([]);
    });
  }

  test('「获取模型」失败路径：4xx → 弹窗显示失败态（不静默）', async ({ page, pageErrors }) => {
    await page.route('**/api/channels/fetch_models', (r) =>
      r.fulfill({
        status: 400,
        contentType: 'application/json',
        // 形状照本次事故：后端把上游 403 包成 400 JSON
        body: JSON.stringify({ success: false, error: 'Auth failed: HTTP 403 (invalid api key?)' }),
      }),
    );

    await page.getByRole('button', { name: '获取模型' }).click();
    const modal = page.locator('.modal-overlay .modal, .ui-modal-overlay .ui-modal-panel').first();
    await expect(modal).toBeVisible();

    const fetchRow = modal.locator('.mm-fetch-row', { hasText: 'legacy-zero-interval' });
    await fetchRow.getByRole('button', { name: '拉取' }).click();

    // 失败不静默：行内渲染失败文案 + 按钮回到可重试的「重试」
    // 新版拉取失败块类名为 .mm-fetch-error（role=alert，含摘要 + 上游原文证据）
    await expect(fetchRow.locator('.mm-fetch-error')).toBeVisible();
    await expect(fetchRow.locator('.mm-fetch-error')).toContainText('403');
    await expect(fetchRow.getByRole('button', { name: '重试' })).toBeVisible();

    // 本次是**故意**打一个 400：浏览器必然在 console 记一条 resource-load 错误，
    // 属预期噪声；过滤掉它再断言「没有其它未捕获异常」。
    const unexpected = pageErrors.filter((e) => !/status of 400/.test(e));
    expect(unexpected, unexpected.join('\n')).toEqual([]);
  });

  test('操作列「测试」打开模型测试弹窗，按来源并发并渲染结论', async ({ page, pageErrors }) => {
    const testCalls: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/api/models/test')) testCalls.push(r.method());
    });

    // wb-coder 行有一个账号来源（workbuddy-1）
    const row = dataRows(page).filter({ hasText: 'wb-coder' }).first();
    // v3.5.1 的表格多了 visibility 列，操作列更靠右：横向滚动容器里直接 click
    // 会在「元素位置不稳定」上耗到超时。显式滚到该格再点。
    const testBtn = row.locator('.mm-act-btn', { hasText: '测试' });
    await testBtn.scrollIntoViewIfNeeded();
    await expect(testBtn).toBeEnabled();
    await testBtn.click();

    const modal = page.locator('.mt-modal');
    await expect(modal).toBeVisible();
    // 目标行预览 + 默认勾选了唯一来源
    await expect(modal.locator('.mt-target')).toContainText('wb-coder');
    await expect(modal.locator('.mt-source.on')).toHaveCount(1);

    await modal.locator('.btn-primary', { hasText: '开始测试' }).click();

    // 开始测试后交给全局后台 runner，结论渲染在独立的「测试结果」弹窗里：
    // 成功徽标（用时/首字）+ 回复正文 + tokens 行
    const resultsDialog = page.getByTestId('model-test-result-dialog');
    const results = resultsDialog.locator('.mt-results');
    await expect(results).toBeVisible();
    await expect(results.locator('.mm-badge-ok')).toContainText('成功');
    await expect(results.locator('.mt-reply')).toContainText('你好！我是测试回复。');
    await expect(results.locator('.mt-slot-meta')).toContainText('tokens: 2 + 9 = 11');

    expect(testCalls.length).toBeGreaterThan(0);
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  for (const [name, detail, errorCode, cooling] of [
    ['旧版路由冷却', '当前路由对象处于冷却期，最早 2026/12/16 01:33:27 恢复；未提前重发', undefined, true],
    ['结构化路由冷却', 'Routing is cooling down; try again later.', 'routing_cooldown', true],
    ['普通上游 429', 'Too Many Requests', undefined, false],
  ] as const) {
    test(`模型测试区分${name}，不给余额建议且不重发`, async ({ page }) => {
      const calls: string[] = [];
      await page.route('**/api/models/test', async (route) => {
        calls.push(route.request().method());
        await route.fulfill({ json: { success: true, data: {
          ok: false, status: 429, error: `upstream returned HTTP 429: ${detail}`, error_code: errorCode,
        } } });
      });
      const row = dataRows(page).filter({ hasText: 'wb-coder' }).first();
      const testBtn = row.locator('.mm-act-btn', { hasText: '测试' });
      await testBtn.scrollIntoViewIfNeeded();
      await testBtn.click();
      await page.locator('.mt-modal').getByRole('button', { name: '开始测试' }).click();
      const result = page.getByTestId('model-test-result-dialog').locator('.mt-results .mt-slot-err');
      if (cooling) {
        await expect(result).toContainText('上游网关暂未转发：');
        await expect(result).toContainText(detail);
        await expect(result).not.toContainText('upstream returned HTTP');
        await expect(result.locator('.mt-slot-hint')).toHaveCount(0);
      } else {
        await expect(result).toContainText('Too Many Requests');
        await expect(result.locator('.mt-slot-hint')).toContainText('查看上游网关日志');
        await expect(result).not.toContainText('上游网关暂未转发');
      }
      await expect(result).not.toContainText('检查账号余额');
      expect(calls).toEqual(['POST']);
    });
  }

  test('勾选后出现批量条，批量操作弹窗列出动作', async ({ page, pageErrors }) => {
    await dataRows(page).first().locator('td').nth(0).locator('input[type=checkbox]').click();
    await expect(page.locator('.mm-batch-chip')).toContainText('已选');

    await page.locator('.mm-batch-chip .btn', { hasText: '批量操作' }).click();
    const modal = page.locator('.modal-overlay .modal, .ui-modal-overlay .ui-modal-panel').last();
    await expect(modal).toBeVisible();
    await expect(modal).toContainText('批量操作');
    await expect(modal.locator('.mm-batch-models code')).toHaveCount(1);
    // 批量目录操作只修改上游配置；客户售价在模型价格页维护。
    await expect(modal.locator('.mm-batch-action')).toHaveCount(4);
    await expect(modal.getByText('删除定价', { exact: true })).toHaveCount(0);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('列设置可以关掉「计价」列', async ({ page, pageErrors }) => {
    await expect(page.locator('.mm-h-price')).toHaveCount(1);
    await page.locator('.mm-colset > button').click();
    const panel = page.locator('.tbl-colset');
    await expect(panel).toBeVisible();
    // 公共面板：原生 checkbox 开关（对齐 TableColumnSettings），按行内列名定位
    // v3.5.1：该列表头文案是「计价」（A2A 的 pricing），不再是「定价」
    await panel.locator('.tbl-colset-row', { hasText: '计价' }).locator('input[type="checkbox"]').click();
    await expect(page.locator('.mm-h-price')).toHaveCount(0);
    // 恢复默认，避免 localStorage 影响后续用例
    await panel.locator('.tbl-colset-reset').click();
    await expect(page.locator('.mm-h-price')).toHaveCount(1);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('旧 localStorage 带已删「启用」列残留 → 不崩、无幽灵列（新键 + 旧键两条路径）', async ({ page, pageErrors }) => {
    // 两条路径都要覆盖（fe-table §9 双保险）：
    //   A) 新键 aigx-tbl-cols.models 里混入 {key:'enable'} → 公共层 sanitizeItems 丢弃未声明键；
    //   B) 只有旧键 aigx-mm-colcfg（含 enable）→ 一次性迁移过滤器按 MM_COL_DEFS 挡掉。
    // 用 addInitScript 在页面脚本之前写入，才能被列状态初始化读到。
    await page.addInitScript(() => {
      localStorage.setItem(
        'aigx-tbl-cols.models',
        JSON.stringify({
          v: 2,
          defaults: [],
          items: [
            { key: 'enable', visible: true, align: 'left' },
            { key: 'model', visible: true, align: 'left' },
            { key: 'alias', visible: true, align: 'left' },
          ],
        }),
      );
    });

    await page.goto('/model-manage');
    await expect(page.locator('h1')).toContainText('模型管理');
    await expect(page.locator('.mm-table')).toBeVisible();

    // 无幽灵列：表头/单元格都不出现 enable
    await expect(page.locator('.mm-h-enable')).toHaveCount(0);
    await expect(page.locator('.mm-c-enable')).toHaveCount(0);

    // 列设置面板不崩：v3.6 共 11 列（选择/上游模型/行为指纹/倍率/计价/可见性/来源/
    // 上下文-输出/能力/模型映射/操作），且不得出现已删的「启用」
    await page.locator('.mm-colset > button').click();
    const panel = page.locator('.tbl-colset');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.tbl-colset-row', { hasText: '启用' })).toHaveCount(0);
    await expect(panel.locator('.tbl-colset-row')).toHaveCount(11);
    // 面板仍可用：改一次对齐 → 触发回写；清洗后的存储不再残留 enable
    await panel.locator('.tbl-colset-row', { hasText: '计价' })
      .locator('.tbl-colset-align button', { hasText: '中' }).click();
    await expect(page.locator('.mm-h-price')).toHaveClass(/ta-center/);
    const persisted = await page.evaluate(() => localStorage.getItem('aigx-tbl-cols.models'));
    expect(persisted ?? '').not.toContain('"enable"');

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('仅旧键 aigx-mm-colcfg（含 enable）→ 一次性迁移过滤，不产生幽灵列', async ({ page, pageErrors }) => {
    await page.addInitScript(() => {
      localStorage.removeItem('aigx-tbl-cols.models');
      localStorage.setItem(
        'aigx-mm-colcfg',
        JSON.stringify([
          { key: 'enable', visible: true, align: 'left' },
          { key: 'model', visible: true, align: 'left' },
          { key: 'alias', visible: true, align: 'left' },
        ]),
      );
    });

    await page.goto('/model-manage');
    await expect(page.locator('h1')).toContainText('模型管理');
    await expect(page.locator('.mm-table')).toBeVisible();

    await expect(page.locator('.mm-h-enable')).toHaveCount(0);
    await expect(page.locator('.mm-c-enable')).toHaveCount(0);
    await page.locator('.mm-colset > button').click();
    const panel = page.locator('.tbl-colset');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.tbl-colset-row', { hasText: '启用' })).toHaveCount(0);
    // 旧键里的 model / alias 顺序偏好仍被迁移保留（列仍按声明集合齐全）
    await expect(panel.locator('.tbl-colset-row')).toHaveCount(11);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('列设置：对齐三档作用于表头与单元格，锁定列不可关', async ({ page, pageErrors }) => {
    await page.locator('.mm-colset > button').click();
    const panel = page.locator('.tbl-colset');
    await expect(panel).toBeVisible();

    // 计价格 → 居中（默认左；公共面板三档文案 左/中/右）
    // v3.5.1 该列表头/面板文案是「计价」（对齐 A2A 的 pricing），旧「定价」已不存在
    const priceRow = panel.locator('.tbl-colset-row', { hasText: '计价' });
    await priceRow.locator('.tbl-colset-align button', { hasText: '中' }).click();
    await expect(page.locator('.mm-h-price')).toHaveClass(/ta-center/);

    // 勾列（锁定）→ 改左对齐；默认是居中
    const checkRow = panel.locator('.tbl-colset-row', { hasText: '选择' });
    await checkRow.locator('.tbl-colset-align button', { hasText: '左' }).click();
    await expect(page.locator('.mm-h-check')).toHaveClass(/ta-left/);

    // 锁定列（选择/上游模型/操作）开关禁用，点不动
    // 注意 must 用「上游模型」精确后缀：hasText:'模型' 会同时命中「模型映射」→ strict 歧义
    await expect(checkRow.locator('input[type="checkbox"]')).toBeDisabled();
    await expect(panel.locator('.tbl-colset-row', { hasText: '上游模型' }).locator('input[type="checkbox"]')).toBeDisabled();

    // 恢复默认：对齐回到各列声明值
    await panel.locator('.tbl-colset-reset').click();
    await expect(page.locator('.mm-h-price')).toHaveClass(/ta-left/);
    await expect(page.locator('.mm-h-check')).toHaveClass(/ta-center/);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('覆盖管理弹窗列出覆盖项，删除入口可达', async ({ page, pageErrors }) => {
    // 原「元信息覆盖」Tab 已并入模型目录：入口在目录工具栏
    await expect(page.getByRole('tab', { name: '元信息覆盖' })).toHaveCount(0);

    await page.getByRole('button', { name: '覆盖管理' }).click();
    const modal = page.locator('.modal-overlay .modal, .ui-modal-overlay .ui-modal-panel').first();
    await expect(modal).toBeVisible();
    await expect(modal).toContainText('元信息覆盖');

    // 覆盖项表格：mock 里 glm-4.7-flash 有覆盖（归属方/上下文/能力）
    const table = modal.locator('.mm-overrides-table');
    await expect(table).toBeVisible();
    await expect(table).toContainText('glm-4.7-flash');
    await expect(table).toContainText('zhipu');
    await expect(table.locator('tbody tr')).toHaveCount(1);
    // 删除按钮挂在操作列（危险色），可点到确认弹窗
    await expect(table.locator('.mm-act-btn.danger')).toHaveCount(1);

    // 新增入口也在弹窗里
    await expect(modal.getByRole('button', { name: '新增覆盖' })).toBeVisible();

    // 关闭后仍在模型目录，倍率配置已移到计费设置。
    //（× 关闭钮与页脚「关闭」按钮同名「关闭」，用 .modal-close 精确定位）
    await modal.locator('.modal-close, .ui-modal-close').click();
    await expect(modal).toHaveCount(0);
    await expect(page.getByRole('tab', { name: '定价倍率' })).toHaveCount(0);
    await expect(page.locator('.mm-layout')).toBeVisible();
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('旧倍率链接打开高级计费，再返回保留模型目录', async ({ page, pageErrors }) => {
    await expect(page.locator('.mm-layout')).toBeVisible();
    await page.goto('/model-manage?tab=ratio');
    await expect(page).toHaveURL(/\/products\?tab=billing&section=ratios/);
    await expect(page.locator('.pd-ratios details')).toHaveJSProperty('open', true);
    await expect(page.locator('.ratio-panel')).toContainText('批量调整倍率');
    await expect(page.locator('.ratio-panel')).toContainText('模型倍率');
    await page.goBack();
    await expect(page.locator('.mm-layout')).toBeVisible();
    await page.goForward();
    await expect(page.locator('.pd-ratios details')).toHaveJSProperty('open', true);
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('价格页（管理员）：5 列双计价、按量三行含缓存价、可编辑、CNY/百万口径', async ({
    page,
    pageErrors,
  }) => {
    // 先挂响应监听再导航：捕获页面直打的 /api/pricing/public（static-server 桩）
    const pricingRes = page
      .waitForResponse((r) => r.url().includes('/api/pricing/public'))
      .then((r) =>
        r.json() as Promise<{
          data: { models: Array<Record<string, unknown>>; user_billing_mode?: string };
        }>,
      );
    await page.addInitScript(() => sessionStorage.setItem('mpg:view', 'table'));
    await page.goto('/pricing');
    // 路由落地在价格页本身，不再被重定向到 /model-manage?tab=ratio
    await expect(page).toHaveURL(/\/pricing$/);
    // 模型管理倍率面板不应出现（那是 /model-manage 的内容）
    await expect(page.locator('.ratio-panel')).toHaveCount(0);

    const displayCurrency = page.getByRole('combobox', { name: '货币' });
    await expect(displayCurrency).toHaveValue('USD');
    await displayCurrency.selectOption('CNY');

    // 顶部计费方式提示条（来自 user_billing_mode，桩为 token）
    const billing = page.locator('.mpg-billing');
    await expect(billing).toBeVisible();
    await expect(billing).toContainText('按量计费');

    // ── 默认客户视图（管理员也一样）：不可见行不渲染；管理员保留行内「编辑价格」
    //    （PP-07：改在售模型价格不必先打开「显示未定价 / 已下架」）──
    const table = page.locator('.mpg-table');
    await expect(table).toBeVisible();
    await expect(table.locator('thead th')).toHaveCount(4);
    await expect(table.locator('thead th').nth(3)).toHaveText('操作');
    await expect(table.locator('.mpg-actions-cell')).toHaveCount(4);
    await expect(table.getByRole('button', { name: '编辑价格' })).toHaveCount(4);
    await expect(page.locator('.mpg-count')).toContainText('共 4 个模型');
    // 开关关（默认）：未定价 / 已下架行对管理员也不渲染
    await expect(table.locator('tbody tr')).toHaveCount(4);
    await expect(
      table.locator('tbody tr').filter({ hasText: 'unpriced-new-model' }),
    ).toHaveCount(0);
    await expect(table.locator('tbody tr').filter({ hasText: 'delisted-model' })).toHaveCount(0);

    // 打开「显示未定价 / 已下架」→ 管理视图 5 列（模型 | 计价类型 | 按量价 | 按次价 | 操作）
    await page.getByRole('switch', { name: '显示未定价 / 已下架' }).click();
    const headers = table.locator('thead th');
    await expect(headers).toHaveCount(5);
    await expect(headers.nth(0)).toHaveText('模型');
    await expect(headers.nth(1)).toHaveText('计价类型');
    await expect(headers.nth(2)).toContainText('按量价');
    await expect(headers.nth(2)).toContainText('百万 Token');
    await expect(headers.nth(3)).toContainText('按次价');
    await expect(headers.nth(3)).toContainText('次');
    await expect(headers.nth(4)).toHaveText('操作');
    // 供应商列已删；旧「输入价 / 输出价 / 缓存价」分列已合并进按量价单元格
    await expect(table.locator('thead')).not.toContainText('供应商');
    await expect(table.locator('thead')).not.toContainText('输入价');
    await expect(table.locator('thead')).not.toContainText('缓存价');

    // 数据行 = 映射聚合名；桩给 4 行客户可见 + 2 行不可见（已下架 / 未定价），
    // 管理视图必须全部渲染（客户视图见下一条用例：那两行**不得**出现）。
    await expect(table.locator('tbody tr')).toHaveCount(6);
    for (const name of [
      'glm-4.7-flash',
      'wb-coder',
      'per-call-model',
      'free-model',
      'delisted-model',
      'unpriced-new-model',
    ]) {
      await expect(table).toContainText(name);
    }
    // 计价类型三态徽标 + 管理端可见性标记（未定价 / 已下架只在全集视图出现）
    await expect(table).toContainText('按量');
    await expect(table).toContainText('按次');
    await expect(table).toContainText('免费');
    const unpricedRow = table.locator('tbody tr').filter({ hasText: 'unpriced-new-model' });
    await expect(unpricedRow).toContainText('未定价');
    const delistedRow = table.locator('tbody tr').filter({ hasText: 'delisted-model' });
    await expect(delistedRow).toContainText('已下架');
    // 管理端开关打开后能看到并能操作不可见行：未定价 →「去配价」；已下架 →「上架」
    await expect(unpricedRow.getByRole('button', { name: '去配价' })).toBeVisible();
    await expect(delistedRow.getByRole('button', { name: '上架' })).toBeVisible();
    // 计数：可见 4（有价且上架）/ 共 6（全集，含未定价与已下架）
    await expect(page.locator('.mpg-count')).toContainText('可见 4 / 共 6 个模型');

    // 按量价单元格：输入/输出/缓存三行小布局（CNY/百万；已切换 CNY、单位 1M）
    const glmRow = table.locator('tbody tr').filter({ hasText: 'glm-4.7-flash' });
    const glmVolume = glmRow.locator('td').nth(2);
    await expect(glmVolume).toContainText('输入');
    await expect(glmVolume).toContainText('输出');
    await expect(glmVolume).toContainText('缓存');
    await expect(glmVolume).toContainText('¥1');
    await expect(glmVolume).toContainText('¥2');
    await expect(glmVolume).toContainText('¥0.5');

    // 未配置缓存价：wb-coder 的缓存行「—」+ hover 提示（不再藏起来）
    const wbRow = table.locator('tbody tr').filter({ hasText: 'wb-coder' });
    await expect(wbRow.locator('.mpg-price-line[title="未配置缓存价"]')).toHaveCount(1);
    // PP-01：模型倍率 ×2 → 实付价 = 基准 ×2（wb 输入 0.5→1、输出 1→2）
    const wbVolume = wbRow.locator('td').nth(2);
    await expect(wbVolume).toContainText('¥1');
    await expect(wbVolume).toContainText('¥2');
    await expect(wbRow).toContainText('实付价 · 模型倍率 ×2');
    // PP-05：有效折扣泛化 —— wb 实付输入 1.0 / 官方 1.25 = 8 折（普通样式徽标）
    await expect(wbRow.locator('.mpg-official-badge')).toContainText('官方价 8 折');
    await expect(wbRow.locator('.mpg-official-badge')).toHaveClass(/mpg-official-badge-normal/);

    // PP-02：两种按次报价都在同一计价单位下展示，避免把 0.5 元每次看成每百万 token。
    const callRow = table.locator('tbody tr').filter({ hasText: 'per-call-model' });
    const callVolume = callRow.locator('td').nth(2);
    await expect(callVolume).toHaveText('不适用');
    const callPrice = callRow.locator('td').nth(3);
    await expect(callPrice).toContainText('¥0.5');
    await expect(callPrice).toContainText('按量套餐每次价');
    await expect(callPrice).toContainText('按次套餐参考');
    await expect(callPrice).toContainText('¥0.25');

    // free：按量价整格「免费」（绝不显示 0），按次价「—」
    const freeRow = table.locator('tbody tr').filter({ hasText: 'free-model' });
    await expect(freeRow.locator('td').nth(2)).toContainText('免费');
    await expect(freeRow.locator('td').nth(3)).toContainText('—');

    const filtersToggle = page.getByRole('button', { name: '筛选', exact: true });
    await expect(filtersToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('combobox', { name: '货币' })).toBeVisible();
    await expect(page.getByRole('textbox', { name: '搜索模型' })).toBeVisible();
    // 常用计价类型直接可点；缓存和排序留在筛选里。
    const typeSeg = page.getByRole('group', { name: '计价类型' });
    const cacheSeg = page.locator('[aria-label="缓存价筛选"]');
    await expect(cacheSeg).toBeHidden();
    await typeSeg.getByRole('button', { name: '按次', exact: true }).click();
    await expect(typeSeg).toBeVisible();
    await expect(table.locator('tbody tr')).toHaveCount(1);
    await expect(table).toContainText('per-call-model');
    await typeSeg.getByRole('button', { name: '全部', exact: true }).click();
    await expect(table.locator('tbody tr')).toHaveCount(6);
    await filtersToggle.click();
    await cacheSeg.getByRole('button', { name: '有缓存价' }).click();
    await expect(table.locator('tbody tr')).toHaveCount(1);
    await expect(table).toContainText('glm-4.7-flash');
    await filtersToggle.click();
    await expect(cacheSeg).toBeHidden();
    await expect(filtersToggle).toHaveAccessibleDescription('1');
    await expect(table.locator('tbody tr')).toHaveCount(1);
    await page.getByRole('button', { name: '清除搜索与筛选' }).click();
    await expect(table.locator('tbody tr')).toHaveCount(6);

    // 搜索真的过滤
    const search = page.locator('.mpg-search input.form-input');
    await search.fill('glm');
    await expect(table.locator('tbody tr')).toHaveCount(1);
    await page.getByRole('button', { name: '清除搜索', exact: true }).click();
    await expect(search).toBeFocused();
    await expect(table.locator('tbody tr')).toHaveCount(6);

    // 操作列：每行「编辑价格」入口；点开行内编辑区含「按次价」字段
    await expect(table.locator('.mpg-actions-cell')).toHaveCount(6);
    await glmRow.getByRole('button', { name: '编辑价格' }).click();
    const editRow = table.locator('.mpg-edit-row');
    await expect(editRow).toHaveCount(1);
    await expect(editRow).toContainText('输入价格（元 / 百万 Token）');
    await expect(editRow).toContainText('按次价（元 / 次，可空）');
    // PP-04：官方价编辑入口（仅 token 型展示；glm 官方输入价预填 10）
    // 模型名含 `.`，不能用 CSS id 选择器（会按 class 解析失败）——用属性选择器。
    await expect(editRow).toContainText('官方输入价（元 / 百万 Token，可空）');
    await expect(editRow.locator('[id="mpg-official-input-glm-4.7-flash"]')).toHaveValue('10');
    const preview = editRow.getByRole('region', { name: '保存前核对售价' });
    const baseInput = editRow.getByRole('spinbutton', { name: '输入价格（元 / 百万 Token）', exact: true });
    const originalPrice = await baseInput.inputValue();
    await baseInput.fill('7.25');
    await expect(preview.locator('dd').first()).toContainText(`按量计价 · 输入 CNY ${originalPrice} / 百万 Token`);
    await expect(preview.locator('dd').nth(1)).toContainText('按量计价 · 输入 CNY 7.25 / 百万 Token');
    await editRow.getByRole('button', { name: '取消' }).click();
    await expect(table.locator('.mpg-edit-row')).toHaveCount(0);

    // 契约锁（R3 断形状，防桩回退）：公开定价不再暴露上游供应商名
    const payload = await pricingRes;
    // 桩对管理员/普通用户返回同一份 6 行（4 可见 + 2 不可见）；真实后端对普通
    // 用户会在 `build_public_pricing` 里先滤掉不可见行 —— 前端防御层见下一条用例。
    expect(payload.data.models.length).toBe(6);
    for (const m of payload.data.models) {
      expect(m).not.toHaveProperty('owned_by');
    }
    // 双计价契约：顶层下发用户计费方式
    expect(payload.data.user_billing_mode).toBe('token');

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('价格页（普通用户）：极简 3 列双计价、无操作列、免费显示免费', async ({
    page,
    pageErrors,
    isMobile,
  }) => {
    // 捕获普通用户拿到的公开定价原文：桩故意含 2 行 listed=false（泄漏形态），
    // 用来证明「不渲染」是前端防御过滤的结果，而不是桩根本没下发。
    const pricingRes = page
      .waitForResponse((r) => r.url().includes('/api/pricing/public'))
      .then((r) => r.json() as Promise<{ data: { models: Array<Record<string, unknown>> } }>);
    await loginAsUser(page);
    await page.addInitScript(() => sessionStorage.setItem('mpg:view', 'table'));
    await page.goto('/pricing');
    await expect(page).toHaveURL(/\/pricing$/);

    const displayCurrency = page.getByRole('combobox', { name: '货币' });
    await expect(displayCurrency).toHaveValue('USD');
    await expect(page.locator('.mpg-price-unit').nth(0)).toHaveText('$ / 百万 Token');
    await expect(page.locator('.mpg-price-unit').nth(1)).toHaveText('$ / 次');
    await displayCurrency.selectOption('CNY');

    // 顶部计费方式提示条对普通用户同样可见（知道自己是哪种扣费）
    await expect(page.locator('.mpg-billing')).toContainText('按量计费');
    // 计数只算客户可见（已定价且上架）的模型
    await expect(page.locator('.mpg-count')).toContainText('共 4 个模型');

    // ── 客户可见性（前端防御层）──
    // 桩**故意**对普通用户也下发 priced=false（未定价）与 listed=false（已下架）
    // 两行，模拟旧后端 / 后端回归的泄漏形态；前端必须防御过滤、不渲染这两行，
    // 也不出现「未定价 / 已下架」标记。
    const simpleTable = page.locator('.mpg-table');
    await expect(simpleTable.locator('tbody tr')).toHaveCount(4);
    await expect(
      simpleTable.locator('tbody tr').filter({ hasText: 'unpriced-new-model' }),
    ).toHaveCount(0);
    await expect(simpleTable.locator('tbody tr').filter({ hasText: 'delisted-model' })).toHaveCount(0);
    await expect(simpleTable.locator('.mpg-unpriced-tag, .mpg-delisted-tag')).toHaveCount(0);
    // 免费模型置顶：默认排序下第一行必须是 free-model
    await expect(simpleTable.locator('tbody tr').first()).toContainText('free-model');

    // 用户端极简三列：模型 | 按量价 | 按次价（无计价类型 / 操作）
    const table = page.locator('.mpg-table');
    await expect(table).toBeVisible();
    const headers = table.locator('thead th');
    await expect(headers).toHaveCount(3);
    await expect(headers.nth(0)).toHaveText('模型');
    await expect(headers.nth(1)).toContainText('按量价');
    await expect(headers.nth(2)).toContainText('按次价');
    // 用户端不得出现管理端专属的「操作 / 编辑价格 / 计价类型」列
    await expect(table.locator('thead')).not.toContainText('操作');
    await expect(table.locator('thead')).not.toContainText('计价类型');
    await expect(table.getByRole('button', { name: '编辑价格' })).toHaveCount(0);
    await expect(table.locator('.mpg-actions-cell')).toHaveCount(0);

    // 价格：CNY 原值；默认 1M → glm ¥1/百万；缓存价直接可见；free 显示「免费」
    const glmRow = table.locator('tbody tr').filter({ hasText: 'glm-4.7-flash' });
    await expect(glmRow).toContainText('¥1');
    await expect(glmRow).toContainText('缓存');
    await expect(glmRow).toContainText('¥0.5');
    await expect(table).toContainText('免费');
    // 官方价折扣徽标：glm 售价 1.0 / 官方 10.0 = ×0.1 → 必须渲染「官方价 1 折」；
    // 免费模型（同样带 official_input_price）在客户视图**不得**出现折扣徽标。
    const freeRow = table.locator('tbody tr').filter({ hasText: 'free-model' });
    await expect(glmRow.locator('.mpg-official-badge')).toHaveCount(1);
    await expect(glmRow.locator('.mpg-official-badge')).toContainText('官方价 1 折');
    await expect(freeRow.locator('.mpg-official-badge')).toHaveCount(0);
    // 桩原文确认：6 行里有 2 行 listed=false、1 行 priced=false。客户页只渲染
    // 4 行是**前端防御过滤**的结果，而不是桩没下发（R3 不许桩自证：断的是页面
    // 对真实下发数据的过滤行为）。
    const customerPayload = await pricingRes;
    expect(customerPayload.data.models.length).toBe(6);
    expect(customerPayload.data.models.filter((m) => m.listed === false).length).toBe(2);
    expect(customerPayload.data.models.filter((m) => m.priced === false).length).toBe(1);
    // 用户端不显示计价类型图例块（图例已整体移除）
    await expect(page.locator('.mpg-legend')).toHaveCount(0);

    const compare = glmRow.getByRole('checkbox', { name: '对比 glm-4.7-flash' });
    const hitArea = glmRow.locator('.mpg-compare-target');
    if (isMobile) {
      const target = await hitArea.boundingBox();
      expect(target?.width).toBeGreaterThanOrEqual(44);
      expect(target?.height).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
    }
    await hitArea.click();
    await expect(compare).toBeChecked();
    await expect(page.getByRole('button', { name: /对比已选/ })).toBeVisible();

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});

test.describe('模型管理 · 思考等级下拉与悬空映射', () => {
  test.beforeEach(async ({ page }) => {
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/model-manage');
    await expect(page.locator('h1')).toContainText('模型管理');
  });

  test('映射弹窗思考等级下拉：候选来自模型声明档位 + 自定义入口', async ({ page, pageErrors }) => {
    // unpriced-model 行的「+ 映射」入口打开弹窗（无声明 → 兜底表候选）
    const row = dataRows(page).filter({ hasText: 'unpriced-model' });
    await row.locator('.mm-alias-add').click();
    const modal = page.locator('.modal-overlay .modal, .ui-modal-overlay .ui-modal-panel').first();
    await expect(modal).toBeVisible();

    // 等级下拉存在且带「不覆盖」空档（弹窗内唯一原生 select）
    const levelSelect = modal.locator('select').first();
    await expect(levelSelect).toBeVisible();
    await expect(levelSelect.locator('option', { hasText: '不覆盖' })).toHaveCount(1);
    // 无声明的模型 → 兜底候选表里有 high（按 value 匹配，防 xhigh 子串误中）
    await expect(levelSelect.locator('option[value="high"]')).toHaveCount(1);
    // 自定义等级哨兵档存在
    await expect(levelSelect.locator('option', { hasText: '自定义等级' })).toHaveCount(1);

    // 选自定义 → 输入框露出
    await levelSelect.selectOption('__custom__');
    await expect(modal.locator('input[placeholder*="自定义等级"]')).toBeVisible();
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('映射弹窗思考等级：目标模型有声明的候选档位', async ({ page, pageErrors }) => {
    // 双击 glm-4.7-flash 的映射名打开弹窗（无声明的模型走「+ 映射」；
    // 声明档位的模型用别名弹窗的目标框切换验证）
    const row = dataRows(page).filter({ hasText: 'unpriced-model' });
    await row.locator('.mm-alias-add').click();
    const modal = page.locator('.modal-overlay .modal, .ui-modal-overlay .ui-modal-panel').first();
    await expect(modal).toBeVisible();

    // 把目标模型切成有声明的 glm-4.7-flash：候选应换成声明的 low/medium/high
    // （Combobox 输入即过滤，Enter 选定过滤后的第一项；idx 初始即 0）
    const combo = modal.locator('.cb-input').first();
    await combo.fill('glm-4.7-flash');
    await page.keyboard.press('Enter');

    const levelSelect = modal.locator('select').first();
    await expect(levelSelect.locator('option[value="low"]')).toHaveCount(1);
    await expect(levelSelect.locator('option[value="medium"]')).toHaveCount(1);
    // 声明表里没有的档位不该出现（兜底表的 minimal/off 不在）
    await expect(levelSelect.locator('option[value="minimal"]')).toHaveCount(0);
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('悬空映射提醒区：列出无宿主行的映射，删除入口可达', async ({ page, pageErrors }) => {
    // 桩 mappings 里 alias-dangling 指向 gone-model（不在 models 清单）
    const section = page.locator('.mm-dangling');
    await expect(section).toBeVisible();
    await expect(section).toContainText('未挂载的模型映射');
    await expect(section.locator('.mm-dg-item')).toHaveCount(1);
    await expect(section.locator('.mm-dg-item')).toContainText('alias-dangling');
    await expect(section.locator('.mm-dg-item')).toContainText('gone-model');
    await expect(section.locator('.mm-dg-item')).toContainText('目标已下线');

    // 正常映射（alias-free → unpriced-model 有宿主行）不进悬空区
    await expect(section.locator('.mm-dg-item', { hasText: 'alias-free' })).toHaveCount(0);
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });


});
