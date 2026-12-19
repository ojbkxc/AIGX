import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chromium, expect } from '@playwright/test';

const [base, log] = process.argv.slice(2);
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
const initial = readFileSync(log, 'utf8').match(/Aigx-[A-Za-z0-9_-]{24}/)?.[0];
assert.ok(initial, 'fixture startup password missing');
const pass = () => 'E2e-' + randomBytes(18).toString('base64url');
const first = 'admin@gmail.com', second = 'custody-reviewer@example.test';
const firstPass = pass(), secondPass = pass();
async function call(path, body, token) {
  const res = await fetch(base + path, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  });
  assert.ok(res.ok, path + ' returned ' + res.status);
  const payload = await res.json();
  assert.notEqual(payload.success, false, path);
  return payload.data ?? payload;
}
const login = async (email, password) => {
  const { token } = await call('/api/auth/login', { email, password });
  assert.ok(token, 'no genuine login token returned');
  return token;
};
const bootstrap = await login(first, initial);
await call('/api/auth/change-password', { old_password: initial, new_password: firstPass }, bootstrap);
const admin = await login(first, firstPass);
await call('/api/users', { email: second, password: secondPass, quota: 0, role: 'admin' }, admin);
const reviewer = await login(second, secondPass);
assert.notEqual(admin, reviewer);

const browser = await chromium.launch({ headless: true, args: ['--disable-background-networking'] });
try {
  async function open(token, email) {
    const ctx = await browser.newContext({ locale: 'zh-CN' });
    await ctx.route('**/*', route => new URL(route.request().url()).origin === base
      ? route.continue() : route.abort());
    const page = await ctx.newPage();
    await page.addInitScript(({ token, email }) => {
      localStorage.setItem('token', token);
      localStorage.setItem('expires_at', String(Date.now() + 360000));
      localStorage.setItem('email', email);
      localStorage.setItem('role', 'admin');
      localStorage.setItem('i18n_lang', 'zh');
    }, { token, email });
    await page.goto(base + '/settings?tab=about&section=settings-sec-maintenance');
    const center = page.getByRole('region', { name: '插件中心', exact: true });
    await center.getByRole('button', { name: '打开插件中心' }).click();
    await center.getByText('Synthetic future package', { exact: true }).click();
    await center.getByRole('button', { name: '管理原包保管' }).click();
    return [page, center.getByRole('region', { name: '官方任务原包保管' })];
  }
  function button(workspace, name) { return workspace.getByRole('button', { name, exact: true }); }
  async function action(page, workspace, name, action, status = 200) {
    const response = page.waitForResponse(res => res.request().method() === 'POST' &&
      new URL(res.url()).pathname === '/api/plugins/sources/official/upstream-task/' + action);
    await button(workspace, name).click();
    const res = await response;
    assert.equal(res.status(), status, action);
    if (status === 200) {
      const { success, data } = await res.json();
      assert.equal(success, true, action);
      assert.equal(data.install_approved, false, action);
      assert.equal(data.runtime_authorized, false, action);
    }
  }
  const [a, wa] = await open(admin, first);
  await action(a, wa, '下载并验签', 'verify');
  await expect(wa.getByText('原包验签通过，尚未由此操作暂存。')).toBeVisible();
  await action(a, wa, '暂存已验签原包', 'stage');
  await expect(wa.getByText('已暂存。请单独复核此版本的权限。')).toBeVisible();
  const [b, wb] = await open(reviewer, second);
  for (const [page, workspace] of [[a, wa], [b, wb]]) {
    await action(page, workspace, '复核暂存权限', 'approval-review');
    await expect(button(workspace, '仅批准原包保管')).toBeDisabled();
    await workspace.getByRole('checkbox').check();
  }
  await action(a, wa, '仅批准原包保管', 'approve');
  await expect(wa.getByText('保管已批准；此回执不授权安装或运行。')).toBeVisible();
  await action(b, wb, '仅批准原包保管', 'approve', 409);
  await expect(wb.getByRole('alert')).toContainText('重新复核');
  await expect(button(wb, '仅批准原包保管')).toHaveCount(0);
} finally {
  await browser.close();
}
