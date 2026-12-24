import { test, expect, loginAsAdmin, loginAsUser } from './fixtures';

/**
 * 请求日志 · 对话浏览 —— 功能级回归。
 *
 * 核心需求：管理员点开一条请求日志就能看到这轮对话说了什么，
 * **不需要**先去系统设置打开调试模式（log_body）。
 */

for (const mode of ['user', 'stale-admin', 'admin'] as const) {
  test(`internal log field is shown only with the admin payload: ${mode}`, async ({ page, isMobile }) => {
    if (mode === 'user') await loginAsUser(page);
    else await loginAsAdmin(page, { sessions: [] });
    await page.route('**/api/logs/requests?*', (route) => route.fulfill({
      json: {
        success: true, total: 1, data: [{
          id: 'privacy-fixture', model: 'fixture-model', created_at: 1_800_000_000, status_code: 200,
          input_tokens: 4, output_tokens: 8, latency_ms: 20, cost: 1,
          ...(mode === 'stale-admin' ? {} : { purge_applied: false, purge_evaluated: false }),
        }],
      },
    }));
    await page.goto('/logs');
    const table = page.getByRole('table');
    await expect(table.getByText('fixture-model', { exact: true })).toBeVisible();
    const header = table.getByRole('columnheader', { name: /^破甲/ });
    await expect(header).toHaveCount(mode === 'admin' && !isMobile ? 1 : 0);
    // Mobile hides the table header; the privileged marker remains in the row
    // and detail. Assert it there too, so hiding a header alone cannot pass.
    if (mode === 'admin') await expect(table).toContainText('处理链未运行');
    else await expect(table).not.toContainText('处理链未运行');
    if (mode !== 'user') {
      await page.getByRole('button', { name: '列设置', exact: true }).click();
      const panel = page.getByRole('group', { name: '列设置', exact: true });
      await expect(panel).toBeVisible();
      await expect(panel.getByText('破甲', { exact: true })).toHaveCount(mode === 'admin' ? 1 : 0);
      await page.getByRole('button', { name: '列设置', exact: true }).click();
    }
    await table.locator('tbody tr').first().click();
    const drawer = page.locator('.ui-drawer-panel');
    await expect(drawer).toBeVisible();
    await expect(drawer.getByText('破甲控制台', { exact: true })).toHaveCount(mode === 'admin' ? 1 : 0);
    if (mode === 'admin') await expect(drawer).toContainText('处理链未运行');
  });
}

test.describe('请求日志对话浏览', () => {
  test('管理员点开日志能看到对话气泡', async ({ page, pageErrors }) => {
    await loginAsAdmin(page);
    await page.goto('/logs');
    await expect(page.locator('.main-content')).toContainText('请求日志');

    // mock 里第一条日志带 conversation
    await page.locator('tbody tr').first().click();
    // 详情弹窗分档：对话内容在独立 Tab 里
    await page.getByRole('tab', { name: '对话内容' }).click();
    const dlg = page.locator('.log-detail-conv');
    await expect(dlg).toBeVisible();
    await expect(dlg).toContainText('对话内容');

    // 两个角色气泡：user 与 assistant
    await expect(page.locator('.log-msg-user')).toHaveCount(1);
    await expect(page.locator('.log-msg-assistant')).toHaveCount(1);
    await expect(page.locator('.log-msg-user')).toContainText('帮我总结这段文本');
    await expect(page.locator('.log-msg-assistant')).toContainText('好的，要点如下');

    // 系统提示只显示字数，不展示正文
    await expect(dlg).toContainText('系统提示');
    await expect(dlg).not.toContainText('内部指令');

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('对话区与 debug 快照相互独立（未开 log_body 也有对话）', async ({ page, pageErrors }) => {
    await loginAsAdmin(page);
    await page.goto('/logs');
    await page.locator('tbody tr').first().click();

    // 这条 mock 日志没有 debug 字段 → 说明对话不依赖 log_body。
    // 没有报文时「原始报文」Tab 根本不出现，对话 Tab 照常在。
    await expect(page.getByRole('tab', { name: '原始报文' })).toHaveCount(0);
    await page.getByRole('tab', { name: '对话内容' }).click();
    await expect(page.locator('.log-detail-conv')).toBeVisible();
    await expect(page.locator('.log-detail-debug')).toHaveCount(0);
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('较早消息被省略时给出提示', async ({ page, pageErrors }) => {
    await loginAsAdmin(page);
    await page.goto('/logs');
    // 第二条日志带 truncated_history
    await page.locator('tbody tr').nth(1).click();
    await page.getByRole('tab', { name: '对话内容' }).click();
    await expect(page.locator('.log-detail-conv-note')).toBeVisible();
    await expect(page.locator('.log-detail-conv-note')).toContainText('较早的消息已省略');
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('管理员点开日志能看到路由回放（候选/选中/被过滤）', async ({ page, pageErrors }) => {
    await loginAsAdmin(page);
    await page.goto('/logs');
    // 第一条 mock 日志带完整路由回放字段
    await page.locator('tbody tr').first().click();
    await page.getByRole('tab', { name: '路由回放' }).click();

    const route = page.locator('.log-detail-route');
    await expect(route).toBeVisible();
    await expect(route).toContainText('路由回放');

    // 候选渠道 chips：ch-1 / ch-2 / ch-3
    await expect(route).toContainText('ch-1');
    await expect(route).toContainText('ch-2');
    await expect(route).toContainText('ch-3');

    // 选中渠道高亮（ch-1 是 selected_channel）。候选行与选中行都会给 ch-1
    // 加 .log-detail-chip-on，断言「至少一个高亮 chip 文本是 ch-1」即可。
    const onChips = route.locator('.log-detail-chip-on');
    await expect(onChips.first()).toContainText('ch-1');

    // 被过滤渠道及原因
    await expect(route).toContainText('circuit_open');
    await expect(route).toContainText('health_check_failed');
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('原始报文 Tab 展示上游端点与请求/响应体', async ({ page, pageErrors }) => {
    await loginAsAdmin(page);
    await page.goto('/logs');

    // 前两条 mock 日志无 debug → 该 Tab 不该出现（无数据不给空 Tab）
    await page.locator('tbody tr').first().click();
    await expect(page.getByRole('tab', { name: '原始报文' })).toHaveCount(0);
    await expect(page.getByRole('tab', { name: '概览' })).toBeVisible();
    // 详情已从 ui Modal 迁到 ui Drawer（右侧抽屉），关闭按钮是 .ui-drawer-close
    await page.locator('.ui-drawer-close').click();

    // 第三条带 debug → 多出「原始报文」Tab，内容完整
    await page.locator('tbody tr').nth(2).click();
    await page.getByRole('tab', { name: '原始报文' }).click();
    const raw = page.locator('.log-detail-debug');
    await expect(raw).toBeVisible();
    await expect(raw).toContainText('上游端点');
    await expect(raw).toContainText('https://upstream.example.com/v1/chat/completions');
    await expect(raw).toContainText('rate limited');

    // 切回概览：错误信息仍在概览里
    await page.getByRole('tab', { name: '概览' }).click();
    await expect(page.locator('.log-detail-error')).toContainText('upstream 429');

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});

/**
 * 安全边界 —— 本轮修的 SSRF / IDOR，用 API 级断言兜住回归。
 *
 * 注意：E2E 的静态桩不实现真实鉴权与校验，这里只验证「前端不会因为
 * 后端拒绝而崩」，真正的规则由后端单测覆盖。
 */
test.describe('安全边界（前端侧）', () => {
  /**
   * ⚠️ 已知产品缺陷（P1，本轮审计发现，未修源码）：
   * `Channels.tsx` 的 `handleSave` catch 里 `setError(err.message)` 之后紧跟
   * `loadChannels()`，而 `loadChannels` 第一行是 `setError('')` —— 同一个 tick 里
   * 后者覆盖前者，于是「保存失败」的错误条永远不显示：用户看到弹窗没关、
   * 一个提示都没有，只能猜。实测（page.route 打 400 + 真实表单提交）：
   * POST 400 → 弹窗仍开 → `.error-message` 计数 0、无 toast、无 console 错误。
   *
   * 断言本身是对的（后端拒绝就必须给用户看得见的原因），所以**不删不改宽**。
   *
   * 这条曾经用 `test.fail()` 钉住「当前实现确实红」，现在已修：`catch` 里改成
   * 「先 `await loadChannels()`（它会 `setError('')`）→ 再 `setError(真实原因)`」，
   * 顺序反转后错误不再被同一个 tick 抹掉。这条从「钉住缺陷」转为**回归守卫** ——
   * 谁把顺序改回去（或把 `setError` 挪到 `loadChannels` 之前），这条就会红。
   */
  test('渠道表单提交内网地址时展示可读错误', async ({ page, pageErrors }) => {
    await loginAsAdmin(page, { sessions: [] });
    // 旧版这条是「页面里有没有 .error-message」—— 打开 /channels 时本来就没有，
    // 于是 `null || typeof === 'string'` 恒成立，等于什么都没验。
    // 现在真的走一遍「添加供应商 → 填内网地址 → 提交」，并让后端返回 400：
    // 前端必须把后端文案显示出来，而不是白屏 / 只在 console 里报。
    await page.route('**/api/channels', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ success: false, error: 'Base URL 不能指向内网地址 (127.0.0.1)' }),
      });
    });

    await page.goto('/channels');
    await page.getByRole('button', { name: '添加供应商' }).click();
    const modal = page.locator('.modal, .ui-modal-panel');
    await expect(modal).toBeVisible();
    // 2026-12 UI 升维：新建弹窗顶部是 5 大协议预设卡片（单步表单）。
    // 本用例走自定义：点「自定义」chip 取消预置高亮，直接填表单。
    await modal.getByRole('option', { name: '自定义' }).click();

    await modal.locator('input[placeholder="例如：OpenAI 官方"]').fill('内网测试供应商');
    // Base URL 输入框按 label 定位（Channels.tsx 的 <Input label="Base URL" />），
    // 不写死 placeholder —— 占位符文案改版（如 deepseek 换成别的示例域）不该炸这条用例。
    await modal.getByLabel('Base URL').fill('http://127.0.0.1:8080/v1');
    // 创建路径的提交键文案是「添加」（编辑才是「更新」）
    const posted: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().includes('/api/channels')) posted.push(r.url());
    });
    await modal.locator('button.btn-primary').filter({ hasText: /^添加$/ }).click();

    // 后端 400 的文案必须出现在**弹窗 body 内**的错误条上（页级那条会被遮罩
    // 盖住，Channels.tsx 的注释写明保存类错误就放弹窗里），弹窗留着可改。
    const err = modal.locator('.error-message');
    await expect(err).toBeVisible();
    await expect(err).toContainText('Base URL 不能指向内网地址');
    await expect(modal).toBeVisible();
    expect(posted.length, '提交必须真的发出 POST（否则上面的断言是空转）').toBe(1);

    // 这条用例**故意**让后端返回 400，浏览器必然往 console 打一条
    // `Failed to load resource: ... 400 (Bad Request)` —— 那是预期内的资源
    // 加载失败，不是页面错误。只放行这一类，其余（真异常 / 其它 console.error）
    // 仍然要红。
    const unexpected = pageErrors.filter((e) => !e.includes('Failed to load resource'));
    expect(unexpected, unexpected.join('\n')).toEqual([]);
  });

  test('旧 /playground 书签重定向到 /chat（不是白屏，也不是另一个页面）', async ({ page, pageErrors }) => {
    // 旧版这条断言的是「/chat 渲染出 .asst-layout」—— 与 `smoke.spec.ts` 的
    // 「页面可渲染：/chat」重复，且它自称验的是「403 提示路径」，实际一个 403
    // 都没造。改成验真正的契约：/playground 这条老书签必须被重定向到 /chat。
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/playground');
    await expect(page).toHaveURL(/\/chat$/);
    await expect(page.locator('.asst-layout')).toBeVisible();

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});

/**
 * 在途请求 —— 对齐 Agent2API「能看到正在跑的请求并终止它」。
 *
 * AIGX 的 RequestLog 只在请求结束后落库，过程中原本完全不可见；
 * 本轮新增进程内登记表 + `/api/logs/inflight` 与 terminate 端点。
 */
test.describe('在途请求', () => {
  test('管理员可查看在途请求并终止', async ({ page, pageErrors }) => {
    await loginAsAdmin(page);
    await page.goto('/logs');
    await expect(page.locator('.main-content')).toContainText('日志与审计');

    await page.getByRole('button', { name: '在途请求' }).click();

    // 面板出现后表格里应有 mock 的那条在途请求
    await expect(page.locator('.main-content')).toContainText('inflight-1');
    await expect(page.locator('.main-content')).toContainText('glm-4.7-flash');
    await expect(page.locator('.main-content')).toContainText('lxchat-glm');

    // 点「终止」→ 二次确认 → 发 POST
    const calls: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/terminate')) calls.push(r.method());
    });
    await page.getByRole('button', { name: '终止', exact: true }).first().click();
    await page.getByRole('button', { name: '终止', exact: true }).last().click();

    await expect.poll(() => calls.length, { timeout: 5000 }).toBeGreaterThan(0);
    expect(calls[0]).toBe('POST');
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});

/**
 * 清空预览 —— 一键清空前先告诉管理员「会删多少条、覆盖哪段时间」。
 */
test.describe('清空预览', () => {
  test('点清空全部时先请求预览并展示条数', async ({ page, pageErrors }) => {
    await loginAsAdmin(page);
    await page.goto('/logs');

    const previewCalls: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/clear-preview')) previewCalls.push(r.url());
    });

    await page.getByRole('button', { name: '更多操作' }).click();
    await page.getByRole('menuitem', { name: '清空全部' }).click();

    await expect.poll(() => previewCalls.length, { timeout: 5000 }).toBeGreaterThan(0);

    const dlg = page.locator('[role="dialog"], .modal, .confirm-dialog').filter({ hasText: '清空日志' }).first();
    await expect(dlg).toContainText('将删除');
    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});
