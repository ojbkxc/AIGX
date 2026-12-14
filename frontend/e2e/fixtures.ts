import { test as base, expect, type Page } from '@playwright/test';

/**
 * 预注入登录态与本地会话数据。
 *
 * 前端把会话完全存在 localStorage（`aigx_playground_sessions` /
 * `aigx_playground_active`），所以不需要任何后端就能构造多会话场景。
 */
export const SESSIONS_KEY = 'aigx_playground_sessions';
export const ACTIVE_KEY = 'aigx_playground_active';

export interface SeedSession {
  id: string;
  title: string;
  model: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  updated_at: number;
}

export function makeSessions(count: number, messageCount = 2): SeedSession[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `s-${i + 1}`,
    title: `会话 ${i + 1}`,
    model: 'glm-4',
    messages: Array.from({ length: messageCount }, (_, j) => ({
      role: (j % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `第 ${i + 1} 个会话的第 ${j + 1} 条消息`,
    })),
    updated_at: Date.UTC(2026, 9, 31) - i * 1000,
  }));
}

/**
 * 注入管理员登录态。
 *
 * 注意：默认**不**写 `must_change_password` —— 该标记会触发路由级强制
 * 改密拦截（除 /profile 外全部重定向），绝大多数页面用例应跳过它。
 */
export async function loginAsAdmin(
  page: Page,
  opts: { sessions?: SeedSession[]; mustChangePassword?: boolean; language?: 'zh' | 'en' | null } = {},
): Promise<void> {
  const { sessions, mustChangePassword = false, language = 'zh' } = opts;
  await page.addInitScript(
    ({ sessionsKey, activeKey, sess, mustChange, preferredLanguage }) => {
      localStorage.setItem('token', 'e2e-token');
      localStorage.setItem('expires_at', String(Date.now() + 24 * 3600 * 1000));
      localStorage.setItem('email', 'admin@aigx.local');
      localStorage.setItem('username', 'admin');
      localStorage.setItem('role', 'admin');
      // 普通用例固定语言；启动语言回归可选择真实的浏览器/GeoIP 路径。
      if (preferredLanguage) localStorage.setItem('i18n_lang', preferredLanguage);
      if (mustChange) localStorage.setItem('must_change_password', '1');
      else localStorage.removeItem('must_change_password');
      if (sess && sess.length > 0) {
        localStorage.setItem(sessionsKey, JSON.stringify(sess));
        localStorage.setItem(activeKey, sess[0].id);
      }
    },
    {
      sessionsKey: SESSIONS_KEY,
      activeKey: ACTIVE_KEY,
      sess: sessions ?? null,
      mustChange: mustChangePassword,
      preferredLanguage: language,
    },
  );
}

/**
 * 注入**普通用户**登录态（非管理员）。
 *
 * 与 [`loginAsAdmin`] 的唯一区别是 `role='user'`——`isAdmin()` 读
 * `role==='admin'`，据此分流「管理端 6 列可编辑 / 用户端极简 3 列」。
 * 用于验证客户视角价格页（不含操作列、无编辑入口）。
 */
export async function loginAsUser(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('token', 'e2e-token');
    localStorage.setItem('expires_at', String(Date.now() + 24 * 3600 * 1000));
    localStorage.setItem('email', 'user@aigx.local');
    localStorage.setItem('username', 'user');
    localStorage.setItem('role', 'user');
    localStorage.setItem('i18n_lang', 'zh');
    localStorage.removeItem('must_change_password');
  });
}

/** 收集控制台错误与未捕获异常，用例结尾断言为空 */
export function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  return errors;
}

export const test = base.extend<{ pageErrors: string[] }>({
  pageErrors: async ({ page }, use) => {
    const errors = collectPageErrors(page);
    await use(errors);
  },
});

/* ── /chat 历史会话的定位助手（对齐 A2A assistant-shell 的 asst-* 结构）──
 * 桌面端历史会话是**常驻左栏**（没有「打开抽屉」这个动作）；窄屏（<900px）
 * 左栏收起，由顶栏 ☰ 打开 MobileDrawer 里的同一组件。所有涉及「看/点会话
 * 列表」的用例都走这两个助手，避免各自写一套断点判断。 */
export function isNarrowViewport(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1280) < 900;
}

/** 当前可见左栏的根选择器（桌面=常驻栏，窄屏=覆盖层里的同一组件） */
export function sideRoot(page: Page): string {
  return isNarrowViewport(page) ? '.mobile-drawer .asst-side' : '.asst-layout > .asst-side';
}

/** 让会话列表可见：桌面直接可见；窄屏先点 ☰ 展开覆盖层。 */
export async function openSideList(page: Page): Promise<void> {
  if (isNarrowViewport(page)) {
    await page.locator('.asst-menu').click();
    await expect(page.locator('.mobile-drawer-overlay')).toBeVisible();
  } else {
    await expect(page.locator('.asst-layout > .asst-side')).toBeVisible();
  }
}

/** 新建空会话（经左栏真实 UI 流），并等空态出现。 */
export async function newChatSession(page: Page): Promise<void> {
  await openSideList(page);
  await page.locator(`${sideRoot(page)} .asst-new`).click();
  await expect(page.locator('.asst-empty')).toBeVisible();
}

export { expect };
