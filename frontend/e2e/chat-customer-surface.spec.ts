import { expect, test } from './fixtures';

const languages = [
  { lang: 'zh', more: '更多操作', debug: '调试', settings: '助手设置', title: '会话标题设置', prompt: '系统提示词', forbidden: ['权限模式', '后端聊天设置', '工具'] },
  { lang: 'en', more: 'More actions', debug: 'Debug', settings: 'Assistant settings', title: 'Conversation title settings', prompt: 'System Prompt', forbidden: ['Permission mode', 'Backend chat settings', 'Tool'] },
] as const;

for (const copy of languages) {
  test(`ordinary chat settings do not fetch or expose operator controls (${copy.lang})`, async ({ page, isMobile }) => {
    const privileged: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (path === '/api/models/meta' || path === '/api/agent/config') privileged.push(path);
    });
    await page.addInitScript((lang) => {
      localStorage.setItem('token', 'e2e-token');
      localStorage.setItem('expires_at', String(Date.now() + 60 * 60 * 1000));
      localStorage.setItem('role', 'user');
      localStorage.setItem('i18n_lang', lang);
    }, copy.lang);

    await page.goto('/chat');
    if (isMobile) await page.getByRole('button', { name: copy.more }).click();
    await page.getByRole('button', { name: copy.settings }).click();
    const settings = page.getByRole('dialog', { name: copy.settings });
    await expect(settings.getByText(copy.title)).toBeVisible();
    await expect(settings.getByText(copy.prompt, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: copy.debug, exact: true })).toHaveCount(0);
    for (const label of copy.forbidden) await expect(settings.getByText(label, { exact: true })).toHaveCount(0);
    expect(privileged).toEqual([]);
  });
}
