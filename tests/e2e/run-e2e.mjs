// 真实浏览器 E2E 执行器（node 直跑，不依赖 vitest 环境）
//
// 目标与凭据一律 env 注入（AIGX_E2E_BASE / AIGX_E2E_USER / AIGX_E2E_PASS），
// 缺任一即 fail-fast——历史默认值（生产 IP 104.223.65.202:9527 + 出厂口令
// admin/123456）已移除：默认直连生产属于凭据入库 + 生产误击风险，CI 由
// run-browser-e2e.mjs 起本地真后端 + mock 上游后注入 env。
import { chromium } from '../../frontend/node_modules/playwright-core/index.mjs';
import { verifyPluginPreviews } from './plugin-preview.mjs';

const BASE = process.env.AIGX_E2E_BASE;
const USER = process.env.AIGX_E2E_USER;
const PASS = process.env.AIGX_E2E_PASS;
if (!BASE || !USER || !PASS) {
  console.error(
    '[e2e] 缺 AIGX_E2E_BASE / AIGX_E2E_USER / AIGX_E2E_PASS env —— 本脚本不再内嵌默认目标与凭据；本地可用 `node tests/e2e/run-browser-e2e.mjs` 一键起真后端+mock 上游',
  );
  process.exit(2);
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} — ${name}${detail ? ` | ${detail}` : ''}`);
};

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
// locale 必须显式 zh-CN：前端 i18n 按 navigator.language 推断（frontend/src/i18n/index.ts:23），
// CI runner 浏览器默认 en-US → 英文 UI → 所有中文文本/title 断言（对话调试按钮、账户 Tab、
// 新建提示词等）全部失配。zh-CN → startsWith('zh') → 中文 UI。
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });

try {
  // 1. 登录页渲染
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle', timeout: 30000 });
  check('登录页加载', (await page.title()).length > 0, await page.title());
  const userInput = page.locator('input#email');
  await userInput.waitFor({ timeout: 10000 });
  check('用户名输入框渲染', await userInput.isVisible());
  check('密码输入框渲染', await page.locator('input#password').isVisible());
  check('登录按钮渲染', await page.locator('button[type="submit"]').isVisible());

  // 2. 填表单 + username 登录
  await userInput.fill(USER);
  await page.locator('input#password').fill(PASS);
  // The isolated runner enables the real ALTCHA widget. Wait for its
  // verified UI state before submitting, without bypassing the challenge.
  await page.getByText('验证成功', { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
  await page.screenshot({ path: 'tests/e2e/screenshots/01-login-filled.png' });
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  check('username 登录成功', !page.url().includes('/login'), page.url());

  // 3. 仪表盘
  await page.waitForLoadState('networkidle');
  await page.screenshot({ path: 'tests/e2e/screenshots/02-dashboard.png', fullPage: false });
  check('仪表盘渲染', await page.locator('aside, nav, .sidebar-desktop').first().isVisible());

  // The isolated runner creates a sample order before opening the browser.
  if (process.env.AIGX_E2E_SAMPLE_ORDER) {
    await page.goto(`${BASE}/orders-admin`);
    await page.getByLabel('按邮箱或用户名筛选').fill('zero-catalog@example.test');
    await page.getByLabel('搜索充值订单').fill('business note');
    const order = page.getByRole('button', { name: process.env.AIGX_E2E_SAMPLE_ORDER, exact: true });
    await order.waitFor({ timeout: 10000 });
    await order.click();
    const orderDetail = page.getByRole('dialog', { name: '充值订单详情' });
    await orderDetail.getByText('Business note 2026', { exact: true }).waitFor();
    check('订单备注与邮箱可查', (await orderDetail.textContent()).includes('zero-catalog@example.test'));
  }

  if (process.env.AIGX_E2E_REFERRAL_CASHBACK === '1') {
    await page.goto(`${BASE}/wallet?tab=referrals`);
    const referral = page.locator('.card').filter({ has: page.getByRole('heading', { name: '邀请计划', exact: true }) });
    await referral.getByRole('button', { name: '复制邀请链接', exact: true }).waitFor({ timeout: 10000 });
    const cashback = referral.getByRole('region', { name: '充值返现', exact: true });
    await cashback.getByText('5%', { exact: true }).waitFor({ timeout: 10000 });
    const paidRow = cashback.getByRole('row').filter({ hasText: '¥100.00' });
    await paidRow.waitFor({ timeout: 10000 });
    const rowText = await paidRow.innerText();
    check('钱包展示已实际入账的 5% 推荐返现', rowText.includes('1,000') && !rowText.includes('cashback-invitee@example.test'));
  }

  // 4. 渠道页
  await page.goto(`${BASE}/channels`, { waitUntil: 'networkidle' });
  await page.screenshot({ path: 'tests/e2e/screenshots/03-channels.png' });
  const rows = await page.locator('table tbody tr').count();
  check('渠道列表加载', rows > 0, `rows=${rows}`);

  // 5. 对话调试
  // 渠道行的对话按钮是图标按钮（无可见文本，title 承载文字），选择器用
  // button.ch-icon-btn[title="对话调试"]（重构后 MessageSquare 图标按钮）
  // 定位 mock 渠道那一行的按钮：前面的套餐用量对账会新增另一个渠道并排在最前，
  // .first() 会点到不含 deepseek-chat 的渠道，这里按渠道名精确取 mock 行。
  const mockRow = page.locator('table tbody tr').filter({ hasText: 'browser-e2e-mock' }).first();
  const chatBtn = mockRow.locator('button.ch-icon-btn[title="对话调试"]').first();
  const hasChat = await chatBtn.isVisible({ timeout: 5000 }).catch(() => false);
  if (hasChat) {
    await chatBtn.click();
    await page.waitForTimeout(1000);
    await page.screenshot({ path: 'tests/e2e/screenshots/04-chat-open.png' });
    check('对话调试弹窗打开', await page.locator('.chat-debugger').isVisible().catch(() => false));

    // 模型搜索（ModelPicker 统一组件：.model-picker-btn 打开弹层，
    // .model-picker-search input 过滤，.model-picker-item 为选项）
    const pickerBtn = page.locator('.model-picker-btn').first();
    if (await pickerBtn.isVisible().catch(() => false)) {
      await pickerBtn.click();
      const search = page.locator('.model-picker-search input');
      if (await search.isVisible().catch(() => false)) {
        check('模型选择器搜索框', true);
        // 搜索第一个渠道的模型片段（DeepSeek官网 → deepseek-*），
        // 断言过滤生效而非固定搜 glm（该渠道不含 glm 模型）
        await search.fill('deepseek');
        await page.waitForTimeout(400);
        const filtered = await page.locator('.model-picker-item').count();
        check('搜索过滤生效', filtered > 0, `deepseek 匹配=${filtered}`);
        await page.screenshot({ path: 'tests/e2e/screenshots/05-model-search.png' });
        await page.keyboard.press('Escape');
      } else {
        check('模型选择器搜索框', false, '未渲染');
      }
    }

    // 发送（chat-debugger-input 输入框 + chat-debugger-send-fab 发送按钮）
    const ta = page.locator('.chat-debugger-input').last();
    await ta.fill('你好，一句话介绍你自己');
    await page.screenshot({ path: 'tests/e2e/screenshots/06-before-send.png' });
    const sendBtn = page.locator('.chat-debugger-send-fab').first();
    if (await sendBtn.isVisible().catch(() => false)) await sendBtn.click();
    else await ta.press('Enter');
    await page.waitForTimeout(9000);
    await page.screenshot({ path: 'tests/e2e/screenshots/07-after-send.png' });
    const assistantMsgs = await page.locator('[class*="assistant"]').count();
    check('对话发送并收到回复', assistantMsgs > 0, `assistant_elements=${assistantMsgs}`);
  } else {
    check('对话调试入口可见', false, '渠道行无对话按钮');
  }

  // 6. 改密表单（账户安全卡片重构后在个人中心 /profile 页——Settings
  //    的「安全」分类只有安全策略/监控/IP 管理；Profile 的「修改密码」
  //    Card 无条件渲染，内含「当前密码」label）
  await page.goto(`${BASE}/profile`, { waitUntil: 'networkidle' });
  await page.screenshot({ path: 'tests/e2e/screenshots/08-profile.png' });
  const hasPwCard = (await page.getByText('当前密码').count()) > 0;
  check('改密表单（账户安全卡片）', hasPwCard);

  // 7. 模型管理（原 /model-presets 目录页已并入 /model-manage，App.tsx 里
  //    /model-presets 是重定向路由——导航锚点用 a[href="/model-manage"]）
  //    侧栏已改为平铺菜单，链接直接可见，不再有分组折叠的前置动作。
  await page.locator('a[href="/model-manage"]').first().click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: 'tests/e2e/screenshots/09-models.png' });
  const modelHeading = await page.getByRole('heading', { name: /模型管理/ }).count();
  const modelSearchVisible = await page.locator('.models-search input').isVisible().catch(() => false);
  check('模型管理页面渲染', modelHeading > 0 || modelSearchVisible, 'heading=' + modelHeading);

  // 8. 提示词库已从主菜单移出；全局搜索仍可直达同一管理页。
  await page.getByRole('button', { name: '搜索页面与配置项', exact: true }).first().click();
  const promptSearch = page.getByRole('dialog', { name: '全局搜索' });
  await promptSearch.getByRole('textbox', { name: '全局搜索' }).fill('提示词库');
  const promptResult = promptSearch.getByRole('button', { name: /^提示词库/ });
  await promptResult.click();
  await page.waitForURL(`${BASE}/prompts`);
  await page.getByRole('heading', { name: /提示词库|Prompts/ }).first().waitFor();
  await page.screenshot({ path: 'tests/e2e/screenshots/10-prompts.png' });
  const promptsHeading = await page.getByRole('heading', { name: /提示词库|Prompts/ }).count();
  const promptsNewBtn = await page.locator('button', { hasText: /新建提示词|New Prompt/ }).first().isVisible().catch(() => false);
  check('提示词库页面渲染', promptsHeading > 0 || promptsNewBtn, 'heading/新按钮可见');

  await verifyPluginPreviews(page, BASE);
  check('插件预览、回执、原包核对与固定记录（桌面和移动端，不访问外部源）', true);

  const trial = await page.evaluate(async () => {
    const path = '/api/plugins/trials/builtin';
    const grantPath = path + '/grant';
    const headers = { Authorization: 'Bearer ' + localStorage.getItem('token') };
    const deny = await fetch(path, { method: 'POST', credentials: 'omit' });
    const missing = await fetch(path, { method: 'POST', headers });
    if (missing.status === 501) return { denied: deny.status, status: missing.status };
    const issued = await fetch(grantPath, { method: 'POST', headers });
    const { data: first } = await issued.json();
    const withGrant = { ...headers, 'X-AIGX-Trial-Grant': first?.grant ?? '' };
    const badBody = await fetch(path, { method: 'POST', headers: withGrant, body: 'not accepted' });
    const ok = await fetch(path, { method: 'POST', headers: withGrant });
    const repeated = await fetch(path, { method: 'POST', headers: withGrant });
    const second = await fetch(grantPath, { method: 'POST', headers });
    const { data: pending } = await second.json();
    const pendingGrant = { ...headers, 'X-AIGX-Trial-Grant': pending?.grant ?? '' };
    const revoked = await fetch(grantPath, { method: 'DELETE', headers: pendingGrant });
    const { data: removal } = await revoked.json();
    const afterRevoke = await fetch(path, { method: 'POST', headers: pendingGrant });
    const { data } = await ok.json();
    return { denied: deny.status, missing: missing.status, status: ok.status, badBody: badBody.status,
      repeated: repeated.status, revoked: removal?.revoked_pending, afterRevoke: afterRevoke.status, data };
  });
  if (process.env.AIGX_E2E_BUILTIN_TRIAL === 'true') {
    check('内置 worker 显式试跑（空请求、仅管理员、不接客户流量或计费）',
      trial.denied === 401 && trial.missing === 400 && trial.status === 200 && trial.badBody === 400 &&
      trial.repeated === 409 && trial.revoked === true && trial.afterRevoke === 409 &&
      trial.data?.mode === 'builtin_admin_trial' && trial.data?.trial?.fixture === 'builtin-fixture-v1' &&
      trial.data?.trial?.heartbeats === 1 && trial.data?.trial?.terminated === true &&
      trial.data?.customer_routing === 'disabled' && trial.data?.billing === 'not_applicable' &&
      trial.data?.third_party_execution === 'not_granted');
    const panel = page.getByRole('region', { name: '插件文件检查' });
    await panel.getByText('内置 worker 试跑', { exact: true }).click();
    await panel.getByRole('button', { name: '允许一次内置试跑', exact: true }).click();
    const received = page.waitForResponse(response =>
      response.url() === new URL('/api/plugins/trials/builtin', BASE).href &&
      response.request().method() === 'POST'
    );
    await panel.getByRole('button', { name: '开始内置试跑', exact: true }).click();
    check('管理员页面按钮已调用真实内置 worker', (await received).status() === 200);
    await panel.getByText('内置试跑通过：心跳和终止均已确认。', { exact: true }).waitFor();
  } else {
    check('内置 worker 默认不可用且未经登录无法访问', trial.denied === 401 && trial.status === 501);
  }

  // 9. 会话撤销：登出后旧 token 立即失效（P1 收尾验收项）
  await page.evaluate(async () => {
    await fetch('/api/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + localStorage.getItem('token') } });
  });
  const revokedStatus = await page.evaluate(async () => {
    const token = localStorage.getItem('token');
    const res = await fetch('/api/users/me', { headers: { Authorization: 'Bearer ' + token } });
    return res.status;
  });
  check('登出后旧 token 立即失效', revokedStatus === 401, 'status=' + revokedStatus);
} catch (e) {
  console.error('E2E 异常:', e.message);
  // 异常 = 用例未跑完 = 失败（防假绿：catch 吞异常后只按已执行断言
  // 判 exit 0 会让闸门放行未跑完的用例）
  results.push({ name: `流程完整性（异常中断：${e.message.split('\n')[0]}）`, ok: false });
  await page.screenshot({ path: 'tests/e2e/screenshots/99-error.png' }).catch(() => {});
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n========== E2E 结果: ${results.length - failed}/${results.length} PASS ==========`);
process.exit(failed > 0 ? 1 : 0);
