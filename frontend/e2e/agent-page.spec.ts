import { test, expect, loginAsAdmin } from './fixtures';
import type { Page } from '@playwright/test';

/**
 * AI 运维页（`/agent`）· 结构与一轮对话的交付面。
 *
 * 为什么这条 spec 是缺口而不是锦上添花：`/agent` 此前**不在任何 spec 的 goto
 * 列表里**（`grep goto(` 全仓一条都没有），而这一轮它整页重写过（客户端配置面
 * `12f0a5b1` + 失败原因交付 `f2656e30`/`b5c9fe94`）。`/chat` 有 chat-*.spec，
 * 于是「AI 运维改坏了」这件事在 E2E 里没有任何一条会红。
 *
 * 覆盖面刻意分两层：
 *   · 结构层：A2A 客户端配置分区 + 对话工作台四件套（会话抽屉 / 消息流 / 输入区 /
 *     设置抽屉）都在，且关键控件可交互；
 *   · 行为层：一轮对话的**交付面**——正文上屏，且「跨模型切换时前面那些模型为什么
 *     失败」必须逐条出现在同一条助手消息里（这是 `b5c9fe94` 之前被压成一句话的
 *     那个缺陷）。
 *
 * 不发真请求：`/api/agent/sessions/:id/chat` 是 SSE，用 page.route 打一帧
 * `final` + 一帧 `notice`（协议见 `api/endpoints/prompts_public.ts` 与
 * `src/agent/api.rs`：每帧 `data: {AgentEvent}`，**不发 [DONE]**）。
 */

const SSE_FRAMES = [
  // 正常正文
  `data: ${JSON.stringify({ type: 'final', content: '正在检查供应商健康状态。' })}`,
  // 跨模型切换成功的 notice：后端把「前面那些模型为何失败」一并送来，
  // 前端必须**逐条**展示（压成一句 = 用户不知道为什么换了模型）
  `data: ${JSON.stringify({
    type: 'notice',
    message: 'glm-4.7-flash: 上游 429 rate limited；claude-sonnet-4: 渠道已禁用',
  })}`,
];

async function stubAgentChat(page: Page): Promise<void> {
  await page.route(/\/api\/agent\/sessions\/[^/]+\/chat$/, async (route) => {
    await route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' },
      body: `${SSE_FRAMES.join('\n\n')}\n\n`,
    });
  });
}

test.describe('AI 运维页 · 结构', () => {
  test('A2A 客户端配置面 + 对话工作台四件套都在，控件可交互', async ({ page, pageErrors }) => {
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/agent');
    await expect(page.locator('.agent-page')).toBeVisible();

    // A2A v3.5.1 客户端配置分区（`12f0a5b1` 新增；此前页面只有对话工作台）
    // A2A 客户端检测面板已下掉（166d46c2）：AI 运维是「用 AI 运维网关」，
    // 不是「给外部客户端配网关」。腾出来的右栏改成运维概览。
    // 窄屏（≤1100px）下右栏降级为覆盖层抽屉：先点「运行信息」按钮打开，再断言。
    // 断言后必须关闭抽屉——抽屉遮罩层会拦截输入区/角色胶囊的后续点击。
    if ((page.viewportSize()?.width ?? 1440) <= 1100) {
      await page.getByRole('button', { name: '运行信息' }).click();
      await expect(page.locator('.mobile-drawer .agent-ops')).toBeVisible();
      // 关闭抽屉：按 Escape（遮罩层点击在窄屏下坐标可能落在 aside 上，不可靠）
      await page.locator('.mobile-drawer').press('Escape');
      await expect(page.locator('.mobile-drawer')).toHaveCount(0);
    } else {
      const panel = page.getByRole('complementary', { name: '运行信息', exact: true });
      await expect(panel).toBeVisible();
      await page.getByRole('button', { name: '运行信息', exact: true }).click();
      await expect(panel).toBeFocused();
      await expect(panel.getByRole('link', { name: '查看完整请求日志' })).toHaveAttribute('href', '/logs');
    }

    // 对话工作台骨架：会话抽屉（sidebar 变体）+ 消息流 + 输入区
    await expect(page.locator('.agent-shell')).toBeVisible();
    await expect(page.locator('.agent-main .agent-messages')).toBeVisible();
    // 空态：标题 + 点击填入草稿的建议
    await expect(page.locator('.agent-empty-title')).toHaveText('AI 运维工作台');
    await expect(page.locator('.agent-empty-prompt').first()).toBeVisible();
    await expect(page.locator('.agent-input-row')).toBeVisible();

    // 输入区：文本域 + 发送键（空输入时禁用）+ 角色胶囊 + 三个图标按钮
    const textarea = page.locator('textarea.agent-input');
    await expect(textarea).toHaveAttribute('placeholder', /输入运维指令/);
    const sendBtn = page.locator('.agent-send-fab');
    await expect(sendBtn).toBeDisabled();
    await textarea.fill('看一下渠道健康');
    await expect(sendBtn).toBeEnabled();
    // 新会话默认只读；用户明确切换才启用原有运维角色。
    const rolePill = page.locator('.agent-role-pill').first();
    await expect(rolePill).toHaveText(/观察员/);
    await expect(rolePill).not.toHaveClass(/operator/);
    await rolePill.click();
    await expect(rolePill).toHaveText(/运维员/);
    await expect(rolePill).toHaveClass(/operator/);
    // 图标按钮：会话列表 / 助手设置 / 清空对话
    await expect(page.getByRole('button', { name: '会话列表', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '助手设置', exact: true })).toBeVisible();
    await expect(page.locator('.agent-icon-btn[title="清空对话"]')).toBeVisible();

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });

  test('设置抽屉：点「助手设置」打开面板（不是空壳抽屉）', async ({ page, pageErrors }) => {
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/agent');
    await page.getByRole('button', { name: '助手设置', exact: true }).click();

    const drawer = page.locator('.mobile-drawer');
    await expect(drawer).toBeVisible();
    // 使用真实静态桩，确认 GET 契约与界面加载一致。
    const settings = await page.request.get('/api/agent/settings');
    expect((await settings.json()).data.maxTurns).toBe(8);
    await expect(drawer.getByRole('switch', { name: /启用 AI 运维助理/ })).toBeVisible();
    const controlCount = await drawer.locator('button, input, textarea, select').count();
    expect(controlCount, '助手设置抽屉里没有任何可交互控件（空壳）').toBeGreaterThan(3);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});

test('手机宽度下快捷入口可点，建议只填草稿，输入法确认不误发', async ({ page }) => {
  await loginAsAdmin(page, { sessions: [] });
  await page.setViewportSize({ width: 390, height: 844 });
  let sends = 0;
  await page.route(/\/api\/agent\/sessions\/[^/]+\/chat$/, (route) => {
    sends += 1;
    return route.abort();
  });
  await page.goto('/agent');
  const nav = page.getByRole('navigation', { name: 'AI 运维导航' });
  const trigger = nav.getByRole('button', { name: '运行信息', exact: true });
  await expect(trigger).toHaveCSS('min-height', '44px');
  await trigger.click();
  const drawer = page.getByRole('dialog', { name: '运行信息' });
  await expect(drawer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(trigger).toBeFocused();

  const suggestion = page.locator('.agent-empty-prompt').first();
  const title = await suggestion.textContent();
  await suggestion.click();
  const input = page.getByRole('textbox', { name: '运维指令输入框' });
  await expect(input).toHaveValue(title?.trim() ?? '');
  await expect(input).toBeFocused();
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(page.locator('.agent-msg-user')).toHaveCount(0);
  expect(sends).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test.describe('AI 运维页 · 一轮对话的交付面', () => {
  test('正文上屏；跨模型切换的逐条失败原因必须一起送达', async ({ page, pageErrors }) => {
    await stubAgentChat(page);
    await loginAsAdmin(page, { sessions: [] });
    await page.goto('/agent');
    await expect(page.locator('.agent-page')).toBeVisible();

    await page.locator('textarea.agent-input').fill('看一下渠道健康');
    await page.locator('.agent-send-fab').click();

    // 助手气泡：正文来自 final 帧
    const assistant = page.locator('.agent-msg-assistant').last();
    await expect(assistant).toContainText('正在检查供应商健康状态。', { timeout: 10_000 });
    // 逐条原因：两个模型的失败原因都要在**同一条**消息里（压成一句时这条会红）
    await expect(assistant).toContainText('glm-4.7-flash: 上游 429 rate limited');
    await expect(assistant).toContainText('claude-sonnet-4: 渠道已禁用');
    // 用户那条消息也在（发送成功的一半）
    await expect(page.locator('.agent-msg-user').last()).toContainText('看一下渠道健康');
    // 收尾：发送键回到可发送形态（busy 复位），页面没有落到错误态
    await expect(page.locator('.agent-send-fab.stop')).toHaveCount(0);
    await expect(page.locator('.agent-error')).toHaveCount(0);

    expect(pageErrors, pageErrors.join('\n')).toEqual([]);
  });
});


test('首次会话尚未创建时可停止，恢复草稿且不发运维指令', async ({ page }) => {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let sent = 0;
  await page.route('**/api/agent/sessions', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    expect(route.request().postDataJSON().role).toBe('observer');
    await held;
    return route.fulfill({ json: { success: true, data: { id: 'new-session' } } });
  });
  await page.route('**/api/agent/sessions/*/chat', async (route) => {
    sent += 1;
    await route.abort();
  });
  await loginAsAdmin(page, { sessions: [] });
  await page.goto('/agent');
  const input = page.getByRole('textbox', { name: '运维指令输入框' });
  await input.fill('查看当前请求状况');
  const creating = page.waitForRequest((request) => request.url().endsWith('/api/agent/sessions') && request.method() === 'POST');
  await page.locator('.agent-send-fab').click();
  await creating;
  try {
    await page.getByRole('button', { name: '停止' }).click();
  } finally {
    release();
  }
  await expect(input).toHaveValue('查看当前请求状况');
  await expect(page.locator('.agent-msg-user')).toHaveCount(0);
  expect(sent).toBe(0);
});
