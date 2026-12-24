import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (!vars) return key;
      return key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? ''));
    },
  }),
}));

vi.mock('../api', () => ({
  batchAccounts: vi.fn(),
  exportAccountFiles: vi.fn(),
  listProviderAccounts: vi.fn(),
  runAccountAction: vi.fn(),
  updateAccountConfig: vi.fn(),
}));

vi.mock('../shared/ProxyForm', () => ({
  default: ({ onChange }: { value: unknown; onChange: (v: { mode: string; url?: string }) => void }) => (
    <button type="button" data-testid="mock-proxy-change" onClick={() => onChange({ mode: 'custom', url: 'socks5://127.0.0.1:1080' })}>
      mock-proxy
    </button>
  ),
}));

import * as api from '../api';
import type { Account } from '../types';
import BatchConfigDialog from './BatchConfigDialog';

const lock = { id: 'p', version: '1.0.0', target: 'wasm32-unknown-unknown', catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 1 };
const makeAccount = (id: string, status: Account['status'] = 'active', revision = 1): Account => ({
  id, tenant_id: 'default', provider: 'Alpha', source_lock: { ...lock, id: `p-${id}` },
  label: `账号${id}`, revision, generation: 1, status,
  credential: { present: true, version: 1, updated_at_ms: 1, expires_at_ms: null },
  dispatch: { eligible: status === 'active', reason: 'eligible', tenant_id: 'default', account_id: id, provider: 'Alpha', generation: 1 },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
});

const A1 = makeAccount('acc-1', 'active', 2);
const A2 = makeAccount('acc-2', 'active', 3);

beforeEach(() => {
  vi.stubGlobal('URL', Object.assign(Object.create(URL), {
    ...URL,
    createObjectURL: vi.fn(() => 'blob:mock'),
    revokeObjectURL: vi.fn(),
  }));
  // jsdom 无 createObjectURL，直接挂到全局 URL 上
  URL.createObjectURL = vi.fn(() => 'blob:mock');
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

  vi.mocked(api.batchAccounts).mockImplementation(async (_signal, _action, items) =>
    items.map(item => ({ id: item.id, ok: true, account: makeAccount(item.id, 'active', item.expectedRevision + 1) })));
  vi.mocked(api.updateAccountConfig).mockImplementation(async (_signal, account) => account as Account);
  vi.mocked(api.runAccountAction).mockImplementation(async (_signal, account) => account as Account);
  vi.mocked(api.exportAccountFiles).mockResolvedValue({ format: 'aigx-provider-accounts/v1', accounts: [], exportedAtMs: 1 });
  vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [A1, A2] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function pickAction(label: string) {
  const radio = screen.getByRole('radio', { name: label }) as HTMLInputElement;
  fireEvent.click(radio);
}

describe('BatchConfigDialog', () => {
  it('runs batch enable and renders per-account outcomes including failures', async () => {
    vi.mocked(api.batchAccounts).mockResolvedValueOnce([
      { id: A1.id, ok: true, account: A1 },
      { id: A2.id, ok: false, error: 'revision_conflict' },
    ]);
    render(<BatchConfigDialog open accounts={[A1, A2]} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    await screen.findByText('成功 1 / 失败 1');
    expect(api.batchAccounts).toHaveBeenCalledWith(expect.anything(), 'enable', [
      { id: A1.id, expectedRevision: 2 }, { id: A2.id, expectedRevision: 3 },
    ]);
    expect(screen.getByTestId(`batch-result-${A2.id}`)).toHaveTextContent('revision_conflict');
  });

  it('warns before disable that wipes all enabled accounts and allows cancel or confirm', async () => {
    // 全局只有 A1 处于 active（A2 已停用），停用 A1 即清空全部启用账号
    vi.mocked(api.listProviderAccounts).mockResolvedValue({ accounts: [A1, makeAccount(A2.id, 'disabled')] });
    render(<BatchConfigDialog open accounts={[A1]} onClose={vi.fn()} />);
    pickAction('批量停用');
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    expect(await screen.findByText(/全部启用账号消失/)).toBeInTheDocument();
    expect(api.batchAccounts).not.toHaveBeenCalled();

    // 取消确认不执行
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api.batchAccounts).not.toHaveBeenCalled();

    // 再确认 → 执行
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认继续' }));
    await waitFor(() => expect(api.batchAccounts).toHaveBeenCalledTimes(1));
  });

  it('revoke asks for confirmation and runs batchAccounts revoke after confirm', async () => {
    render(<BatchConfigDialog open accounts={[A1]} onClose={vi.fn()} />);
    pickAction('批量撤销');
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    expect(await screen.findByText(/永久销毁服务端凭据/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认继续' }));
    await waitFor(() => expect(api.batchAccounts).toHaveBeenCalledWith(expect.anything(), 'revoke', expect.anything()));
  });

  it('batch proxy uses ProxyForm value and calls updateAccountConfig per account', async () => {
    render(<BatchConfigDialog open accounts={[A1, A2]} onClose={vi.fn()} />);
    pickAction('修改代理');
    fireEvent.click(screen.getByTestId('mock-proxy-change'));
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    await waitFor(() => expect(api.updateAccountConfig).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.updateAccountConfig).mock.calls[0][2]).toEqual({ proxy: { mode: 'custom', url: 'socks5://127.0.0.1:1080' } });
  });

  it('batch concurrency validates 0..999 and writes maxConcurrent', async () => {
    render(<BatchConfigDialog open accounts={[A1]} onClose={vi.fn()} />);
    pickAction('并发上限');
    fireEvent.change(screen.getByLabelText('并发上限数值'), { target: { value: '1200' } });
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('0~999');
    expect(api.updateAccountConfig).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('并发上限数值'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    await waitFor(() => expect(api.updateAccountConfig).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.updateAccountConfig).mock.calls[0][2]).toEqual({ maxConcurrent: 25 });
  });

  it('batch usageQuery writes interval/timeout/retries', async () => {
    render(<BatchConfigDialog open accounts={[A1]} onClose={vi.fn()} />);
    pickAction('查询设置');
    fireEvent.change(screen.getByLabelText('查询间隔秒数'), { target: { value: '120' } });
    fireEvent.change(screen.getByLabelText('超时秒数'), { target: { value: '20' } });
    fireEvent.change(screen.getByLabelText('重试次数'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    await waitFor(() => expect(api.updateAccountConfig).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.updateAccountConfig).mock.calls[0][2]).toEqual({
      usageQuery: { interval_seconds: 120, timeout_seconds: 20, retry_count: 3 },
    });
  });

  it('batch limiters writes rules via updateAccountConfig', async () => {
    render(<BatchConfigDialog open accounts={[A1]} onClose={vi.fn()} />);
    pickAction('限流器规则');
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    await waitFor(() => expect(api.updateAccountConfig).toHaveBeenCalledTimes(1));
    const patch = vi.mocked(api.updateAccountConfig).mock.calls[0][2];
    expect(patch.limiters?.length).toBe(1);
    expect(patch.limiters?.[0].threshold).toBe(100000);
  });

  it('sequential renew continues after failure and lists failure details', async () => {
    vi.mocked(api.runAccountAction)
      .mockRejectedValueOnce(new Error('token_expired'))
      .mockResolvedValueOnce(A2);
    render(<BatchConfigDialog open accounts={[A1, A2]} onClose={vi.fn()} />);
    pickAction('逐个续期');
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    await screen.findByText('成功 1 / 失败 1');
    expect(api.runAccountAction).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId(`batch-result-${A1.id}`)).toHaveTextContent('token_expired');
  });

  it('export calls exportAccountFiles per selected account and triggers downloads', async () => {
    const onDone = vi.fn();
    render(<BatchConfigDialog open accounts={[A1, A2]} onClose={vi.fn()} onDone={onDone} />);
    pickAction('导出选中账号');
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    await screen.findByText('成功 2 / 失败 0');
    expect(api.exportAccountFiles).toHaveBeenCalledTimes(2);
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
