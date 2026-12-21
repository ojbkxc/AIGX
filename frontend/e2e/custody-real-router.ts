import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, expect, type Page, type Locator } from '@playwright/test';

const [base] = process.argv.slice(2);
assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
const { firstPass, secondPass, ordinaryPass } = JSON.parse(readFileSync(0, 'utf8'));
const first = 'custody-admin@example.test', second = 'custody-reviewer@example.test';
async function call(path: string, body: unknown, token?: string | null, status = 200) {
  const res = await fetch(base + path, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, status, path);
  const payload = await res.json();
  if (status !== 200) {
    assert.equal(payload.success, false, path);
    return payload;
  }
  assert.notEqual(payload.success, false, path);
  return payload.data ?? payload;
}
const login = async (email: string, password: string) => {
  const { token } = await call('/api/auth/login', { email, password });
  assert.ok(token, 'no genuine login token returned');
  return token;
};
const admin = await login(first, firstPass);
const reviewer = await login(second, secondPass);
const ordinary = await login('custody-ordinary@example.test', ordinaryPass);
assert.notEqual(admin, reviewer);
assert.notEqual(admin, ordinary);

const browser = await chromium.launch({ headless: true, args: ['--disable-background-networking'] });
try {
  const open = async (token: string, email: string) => {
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
    const response = await page.goto(base + '/plugin-installations');
    assert.ok(response && response.ok(), 'SPA navigation returned ' + response?.status());
    assert.match(response.headers()['content-type'] ?? '', /^text\/html\b/, 'SPA must return HTML');
    assert.equal(new URL(page.url()).origin, base);
    const center = page.getByRole('region', { name: '插件安装与源', exact: true });
    await center.getByText('Synthetic future package', { exact: true }).click();
    await center.getByRole('button', { name: '管理原包保管' }).click();
    return [page, center.getByRole('region', { name: '官方任务原包保管' })] as const;
  };
  const button = (workspace: Locator, name: string) => workspace.getByRole('button', { name, exact: true });
  const action = async (page: Page, workspace: Locator, name: string, action: string, status = 200) => {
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
      return res.request().postDataJSON();
    }
    return null;
  };
  const [a, wa] = await open(admin, first);
  await action(a, wa, '下载并验签', 'verify');
  await expect(wa.getByText('原包验签通过，尚未由此操作暂存。')).toBeVisible();
  const candidate = await action(a, wa, '暂存已验签原包', 'stage');
  await expect(wa.getByText('已暂存。请单独复核此版本的权限。')).toBeVisible();
  const [b, wb] = await open(reviewer, second);
  for (const [page, workspace] of [[a, wa], [b, wb]] as const) {
    await action(page, workspace, '复核暂存权限', 'approval-review');
    await expect(button(workspace, '仅批准原包保管')).toBeDisabled();
    await workspace.getByRole('checkbox').check();
  }
  await action(a, wa, '仅批准原包保管', 'approve');
  await expect(wa.getByText('保管已批准；此回执不授权安装或运行。')).toBeVisible();
  await action(b, wb, '仅批准原包保管', 'approve', 409);
  await expect(wb.getByRole('alert')).toContainText('重新复核');
  await expect(button(wb, '仅批准原包保管')).toHaveCount(0);

  // The actual browser already exercised Stage/approval. Use exactly its request
  // and the corresponding signed-in HTTP sessions, not mock responses or a live UI.
  const source = '/api/plugins/sources/official/upstream-task';
  const reviewPath = source + '/install-review';
  const installPath = source + '/install';
  await call(reviewPath, candidate, null, 401);
  await call(reviewPath, candidate, ordinary, 403);
  const inspected = await call(reviewPath, candidate, admin);
  assert.equal(inspected.mode, 'official_a2a_task_private_install_review_read_only');
  assert.equal(inspected.install_enabled, false);
  assert.equal(inspected.runtime_authorized, false);
  const { review } = inspected;
  assert.equal(review.approval_revision, 1);
  assert.equal(review.install_revision, 0);
  assert.equal(review.binding.plugin_id, candidate.plugin_id);
  assert.equal(review.binding.version, candidate.version);
  assert.equal(review.binding.archive_sha256, candidate.archive_sha256);
  assert.equal(review.permissions.notify, false);

  const request = {
    candidate, expected_receipt_sha256: review.receipt_sha256,
    expected_stage_sha256: review.stage_sha256,
    expected_permissions_sha256: review.binding.permissions_sha256,
    expected_approval_revision: review.approval_revision,
    expected_install_revision: review.install_revision, confirm_install: true,
  };
  await call(installPath, request, ordinary, 403);
  await call(installPath, { ...request, confirm_install: false }, admin, 409);
  const saved = await call(installPath, request, admin);
  assert.equal(saved.mode, 'official_a2a_task_private_install_disabled');
  assert.equal(saved.install_recorded, true);
  assert.equal(saved.install_enabled, false);
  assert.equal(saved.runtime_authorized, false);
  const { installation } = saved;
  assert.match(installation.installation_id, /^[a-f0-9-]{36}$/);
  assert.equal(installation.revision, 1);
  assert.equal(installation.scope, 'private_custody');
  assert.equal(installation.enabled, false);
  assert.equal(installation.runtime_authorized, false);
  assert.equal(installation.receipt_sha256, review.receipt_sha256);
  assert.equal(installation.stage_sha256, review.stage_sha256);
  assert.deepEqual(installation.binding, review.binding);
  const again = await call(reviewPath, candidate, reviewer);
  assert.equal(again.review.install_revision, 1);
  await call(installPath, request, reviewer, 409);

  const identity = { plugin_id: candidate.plugin_id, version: candidate.version };
  const deny = await call(source + '/revocation-review', identity, reviewer);
  assert.equal(deny.review.receipt_sha256, review.receipt_sha256);
  const revoked = await call(source + '/revoke', {
    receipt: identity, expected_receipt_sha256: deny.review.receipt_sha256,
    expected_approval_revision: deny.review.approval_revision,
    expected_revocation_revision: deny.review.revocation_revision,
    reason: 'security_concern', confirm_revocation: true,
  }, reviewer);
  assert.equal(revoked.revocation.receipt.revocation_revision, 1);
  assert.equal(revoked.custody_revoked, true);
  assert.equal(revoked.runtime_authorized, false);
  const blocked = await call(reviewPath, candidate, admin, 409);
  assert.match(blocked.error ?? blocked.message, /revoked/i);
  await call(installPath, request, admin, 409);
} finally {
  await browser.close();
}
