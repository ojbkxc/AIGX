import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import BatchActionsDialog from './BatchActionsDialog';
import type { RunConfigBatch } from './BatchAccountSettings';
import { updateAccountConfig } from './api';
import type { Account } from './types';
import { planSettings, type BatchDraft } from './settings/batch';

vi.mock('./api', async importOriginal => ({
  ...await importOriginal<typeof import('./api')>(), updateAccountConfig: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, args?: Record<string, unknown>) =>
    key.replace(/\{\{(\w+)\}\}/g, (_, field) => String(args?.[field])) }),
}));

const account = (n: number, props?: Partial<Account>): Account => {
  const id = '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
  return {
    id, tenant_id: 'tenant', provider: 'CodeArts', channel_id: 'codearts-cn', revision: n, generation: 1,
    source_lock: { id: 'codearts', version: '1.0.0', target: 'wasm32-unknown-unknown',
      archive_bytes: 1, archive_sha256: 'a'.repeat(64), catalog_sha256: 'b'.repeat(64) },
    label: 'private-' + n, status: 'active', login_session: null, created_at_ms: 0, updated_at_ms: 1,
    dispatch: { tenant_id: 'tenant', channel_id: 'codearts-cn', provider: 'CodeArts', account_id: id,
      eligible: true, reason: 'eligible', generation: 1 },
    credential: { present: true, version: 1, updated_at_ms: 1, expires_at_ms: null },
    limiterGroups: [], ...props,
  };
};
const run: RunConfigBatch = async fn => { await fn(new AbortController().signal); };
const send = vi.mocked(updateAccountConfig);
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const input = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
const preview = () => click('预览变更');
const confirm = () => click(/确认修改/);
const results = () => screen.findByRole('list', { name: '批量操作结果' });
function dialog(accounts: Account[], selected = accounts) {
  return <BatchActionsDialog accounts={accounts} selected={new Set(selected.map(a => a.id))} busy={false}
    masked runConfigBatch={run} onClose={vi.fn()} onRun={vi.fn()} />;
}
beforeEach(() => {
  send.mockImplementation(async (_, a, patch) => ({ ...account(a.revision), ...patch, revision: a.revision + 1 }));
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('requires a fresh preview, keeps masked names and submits only visible checked rows', async () => {
  const rows = [account(1), account(2), account(3)];
  const view = render(dialog(rows, rows.slice(0, 2)));
  expect(button('预热')).toBeDisabled();
  click('并发上限');
  for (const value of ['', '-1', '1.1', '1000']) {
    input('并发上限数值', value); preview();
    expect(screen.getByRole('alert')).toHaveTextContent('0–999');
  }
  input('并发上限数值', '4'); preview();
  expect(button('确认修改 2 个账号')).toBeEnabled();
  input('并发上限数值', '5');
  expect(screen.queryByRole('button', { name: /确认修改/ })).toBeNull();
  preview(); input('搜索账号', '#2');
  expect(screen.queryByRole('button', { name: /确认修改/ })).toBeNull();
  preview();
  view.rerender(dialog([rows[0], { ...rows[1], revision: 5 }, rows[2]]));
  expect(screen.queryByRole('button', { name: /确认修改/ })).toBeNull();
  expect(send).not.toHaveBeenCalled();
  view.rerender(dialog(rows)); preview(); confirm();
  const list = await results();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(expect.any(AbortSignal), rows[1], { maxConcurrent: 5 });
  expect(list).toHaveTextContent('•••• · #2');
  expect(list).toHaveTextContent('已保存');
  expect(view.container.ownerDocument.body).not.toHaveTextContent('private-');
});

it('stops on a conflict and separates skipped, saved and unsent accounts without retry', async () => {
  render(dialog([account(1, { maxConcurrent: 0 }), account(2), account(3), account(4)]));
  send.mockResolvedValueOnce(account(2, { revision: 3, maxConcurrent: 0 }))
    .mockRejectedValueOnce({ status: 409, message: 'should-not-echo' });
  click('并发上限'); input('并发上限数值', '0'); preview(); click('确认修改 3 个账号');
  const list = await results();
  expect(send.mock.calls.map(call => call[1].revision)).toEqual([2, 3]);
  expect(list).toHaveTextContent('无需更改');
  expect(list).toHaveTextContent('已保存');
  expect(list).toHaveTextContent('账号或策略已变化，未保存');
  expect(list).toHaveTextContent('未提交');
  expect(list).not.toHaveTextContent('should-not-echo');
  expect(screen.getByRole('status')).toHaveTextContent('已保存 1，无需更改 1，冲突或未确认 1，未提交 1');
});

it.each([
  ['unchanged revision', account(1, { maxConcurrent: 7 })],
  ['wrong fields', account(1, { revision: 2, maxConcurrent: 5 })],
  ['another identity', account(2, { maxConcurrent: 7 })],
  ['different plugin source', account(1, { revision: 2, maxConcurrent: 7, source_lock: { ...account(1).source_lock, version: '2.0.0' } })],
] as const)('stops on an unconfirmed receipt with %s', async (_, receipt) => {
  send.mockResolvedValueOnce(receipt);
  render(dialog([account(1), account(2)])); click('并发上限');
  input('并发上限数值', '7'); preview(); confirm();
  const list = await results();
  expect(list).toHaveTextContent('提交未确认');
  expect(list).toHaveTextContent('未提交');
  expect(list).not.toHaveTextContent('已保存');
  expect(send).toHaveBeenCalledTimes(1);
});

it('validates a custom proxy, discards hidden fields, and never treats a missing direct receipt as success', async () => {
  render(dialog([account(1)])); click('修改代理');
  expect(screen.queryByText('跟随系统代理')).toBeNull();
  fireEvent.click(screen.getByRole('radio', { name: '自定义 URL' }));
  input('代理 URL', 'invalid'); preview();
  expect(screen.queryByRole('button', { name: /确认修改/ })).toBeNull();
  input('代理 URL', 'https://example.com:8080'); preview();
  expect(button('确认修改 1 个账号')).toBeEnabled();
  fireEvent.click(screen.getByRole('radio', { name: '直连' }));
  expect(screen.queryByRole('button', { name: /确认修改/ })).toBeNull();
  send.mockResolvedValueOnce(account(1, { revision: 2 }));
  preview(); confirm();
  expect(await results()).toHaveTextContent('提交未确认');
  expect(send.mock.calls[0][2]).toEqual({ proxy: { mode: 'direct' } });
});

it('writes only validated query timings, leaving credentials and thresholds alone', async () => {
  render(dialog([account(1)])); click('查询设置');
  input('查询间隔秒数', '12'); input('超时秒数', '14'); input('重试次数', '10');
  preview(); expect(screen.getByRole('alert')).toHaveTextContent('查询间隔必须');
  input('查询间隔秒数', '0'); preview(); expect(screen.getByRole('alert')).toHaveTextContent('15–180');
  input('超时秒数', '15'); preview(); confirm();
  expect(await results()).toHaveTextContent('已保存');
  expect(send.mock.calls[0][2]).toEqual({ usageQuery: { interval_seconds: 0, timeout_seconds: 15, retry_count: 10 } });
});

it('copies query timings into a draft without including credentials or copying a hidden account', async () => {
  const source = account(1, { usageQuery: { interval_seconds: 90, timeout_seconds: 45, retry_count: 3,
    credential_value: 'private-query', credential_mode: 'custom', low_balance_threshold: 5 } });
  const target = account(2);
  render(dialog([source, target], [target]));
  click('查询设置');
  input('复制自账号', '0');
  expect(screen.getByLabelText('查询间隔秒数')).toHaveValue(90);
  expect(document.body).not.toHaveTextContent('private-query');
  input('搜索账号', '#2');
  expect(screen.queryByLabelText('复制自账号')).toBeNull();
  preview(); expect(send).not.toHaveBeenCalled();
  confirm(); expect(await results()).toHaveTextContent('已保存');
  expect(send).toHaveBeenCalledWith(expect.any(AbortSignal), target,
    { usageQuery: { interval_seconds: 90, timeout_seconds: 45, retry_count: 3 } });
});

const native = { id: 'native', action: 'deprioritize', enabled: true, target: 'models',
  conditions: [{ sourceId: 'private-plan', models: ['one'], threshold: 5 }, { comparison: 'lte', threshold: 1 }] };
const legacy = { id: 'old', enabled: true, legacy: { id: 'old', enabled: true }, conditions: [{ metric: 'tokens' }] };
it.each(['append', 'replace', 'enable', 'disable', 'clear'])('keeps native limiter semantics for %s', async mode => {
  const enabled = mode !== 'enable';
  const old = [{ ...native, enabled }, { ...legacy, enabled, legacy: { ...legacy.legacy, enabled } }];
  render(dialog([account(1, { limiterGroups: old })])); click('限制器');
  input('限流规则模式', mode);
  const editing = mode === 'append' || mode === 'replace';
  if (editing) {
    preview(); expect(screen.getByRole('alert')).toHaveTextContent('请至少添加一条限制规则');
    click('添加限制器');
    expect(screen.queryByText('条件表达式')).toBeNull();
    click('确定');
  }
  preview();
  expect(send).not.toHaveBeenCalled();
  confirm();
  expect(await results()).toHaveTextContent('已保存');
  const { limiterGroups: groups } = send.mock.calls[0][2];
  if (editing) {
    expect(groups?.slice(0, -1)).toEqual(mode === 'append' ? old : []);
    expect(groups?.[groups.length - 1]).toMatchObject({ action: 'skip', target: 'account', conditions: [
      { sourceId: 'local', metric: 'tokens', threshold: 100000, window: { seconds: 18000 } },
    ] });
  } else if (mode === 'clear') expect(groups).toEqual([]);
  else expect(groups).toEqual([{ ...native, enabled: !enabled },
    { ...legacy, enabled: !enabled, legacy: { ...legacy.legacy, enabled: !enabled } }]);
});

it('offers only lossless limiter templates and never borrows a private source or additional fields', async () => {
  const rule = { id: 'simple', enabled: true, kind: 'low_balance' as const, threshold: 5, window_seconds: 0 };
  const group = { id: rule.id, enabled: true, legacy: rule, action: 'skip', target: 'account',
    conditions: [{ join: 'or', sourceId: 'account', models: [], threshold: 5, comparison: 'lte', metric: 'remaining' }] };
  const target = account(3);
  render(dialog([account(1, { limiterGroups: [native], limiters: [rule] }),
    account(2, { limiterGroups: [group], limiters: [rule] }), target], [target]));
  click('限制器');
  const templates = screen.getByLabelText('复制自账号');
  expect(templates).toHaveTextContent('•••• · #2');
  expect(templates).not.toHaveTextContent('#1');
  input('复制自账号', '0');
  preview(); confirm();
  expect(await results()).toHaveTextContent('已保存');
  expect(send.mock.calls[0][2]).toEqual({ limiterGroups: [group] });
});

it('rejects the whole preview for missing native data, duplicate ids, cross-tenant or revoked accounts', () => {
  const draft: BatchDraft = { mode: 'clear', rules: [], proxy: { mode: 'direct' }, concurrency: '', interval: '', timeout: '', retries: '' };
  for (const row of [account(1), account(2, { limiterGroups: undefined }), account(2, { status: 'revoked' }),
    account(2, { tenant_id: 'other', dispatch: { ...account(2).dispatch, tenant_id: 'other' } })]) {
    expect(typeof planSettings([account(1), row], 'limiters', draft)).toBe('string');
  }
});

it('locks the form during a write, and supports stopping before the next account', async () => {
  let finish!: (receipt: Account) => void;
  send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(dialog([account(1), account(2)])); click('并发上限'); input('并发上限数值', '5');
  preview(); confirm();
  expect(button('修改代理')).toBeDisabled();
  expect(screen.getByLabelText('搜索账号')).toBeDisabled();
  click(/停止后续操作/);
  await act(async () => { finish(account(1, { revision: 2, maxConcurrent: 5 })); });
  const list = await results();
  expect(within(list).getAllByRole('listitem')).toHaveLength(2);
  expect(list).toHaveTextContent('未提交');
  expect(send).toHaveBeenCalledTimes(1);
});
