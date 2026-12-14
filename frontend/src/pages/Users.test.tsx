import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Users from './Users';
import { setQuotaPerYuan } from '../lib/quotaRate';

const api = vi.hoisted(() => ({
  listUsers: vi.fn(),
  getMe: vi.fn(),
  listGroups: vi.fn(),
  updateUser: vi.fn(),
  createUser: vi.fn(),
  adjustUserQuota: vi.fn(),
}));
vi.mock('../api', () => ({ api }));
vi.mock('../components/Toast', () => ({ useToast: () => () => {} }));

const ACCOUNT = { id: 'u-1', email: 'reader@example.com', username: 'Reader', quota: 1000, used_quota: 0, remaining: 400, status: 'active' };

function page() {
  render(<MemoryRouter><Users /></MemoryRouter>);
}

async function accountRow() {
  const cell = await screen.findByText(ACCOUNT.email);
  if (!cell.closest('tr')) throw new Error('row missing');
  return within(cell.closest('tr')!);
}

async function adjustment(name = '调整用户额度') {
  const row = await accountRow();
  fireEvent.click(row.getByTitle('更多操作'));
  fireEvent.click(screen.getByRole('button', { name }));
  return within(await screen.findByRole('dialog'));
}

function preview(dialog: ReturnType<typeof within>, delta: string, reason: string) {
  fireEvent.change(dialog.getByLabelText('调整量（额度）'), { target: { value: delta } });
  fireEvent.change(dialog.getByLabelText('调整原因'), { target: { value: reason } });
  fireEvent.click(dialog.getByRole('button', { name: '预览额度调整' }));
}

describe('Users quota adjustment', () => {
  beforeEach(() => {
    setQuotaPerYuan(200);
    localStorage.clear();
    Object.values(api).forEach((fn) => fn.mockReset());
    api.listUsers.mockResolvedValue({ success: true, data: [ACCOUNT], total: 1 });
    api.getMe.mockResolvedValue({ success: true, data: { ...ACCOUNT, id: 'admin', email: 'admin@example.com' } });
    api.listGroups.mockResolvedValue({ success: true, data: [] });
  });
  afterEach(cleanup);

  it('shows server available rather than subtracting spend locally, and profile edit omits quota', async () => {
    api.updateUser.mockResolvedValue({ success: true });
    page();
    const row = await accountRow();
    expect(row.getByText('2.00')).toBeTruthy();
    fireEvent.click(row.getByTitle('编辑'));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.queryByLabelText(/配额|额度/)).toBeNull();
    fireEvent.change(dialog.getByLabelText('昵称'), { target: { value: 'Changed' } });
    fireEvent.click(dialog.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.updateUser).toHaveBeenCalledOnce());
    expect(api.updateUser.mock.calls[0][1]).not.toHaveProperty('quota');
    expect(api.adjustUserQuota).not.toHaveBeenCalled();
  });

  it('links to the ledger for the selected account only', async () => {
    page();
    const row = await accountRow();
    fireEvent.click(row.getByTitle('更多操作'));
    expect(screen.getByRole('link', { name: '查看额度流水' }).getAttribute('href')).toBe('/wallet-ledger/u-1');
  });

  it('allows creating a user without supplying an initial balance', async () => {
    api.createUser.mockResolvedValue({ success: true });
    page();
    await accountRow();
    fireEvent.click(screen.getByRole('button', { name: '+ 新建用户' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('邮箱 *'), { target: { value: 'new@example.com' } });
    fireEvent.change(dialog.getByLabelText('密码 *'), { target: { value: 'example-password' } });
    expect(dialog.getByLabelText<HTMLInputElement>('初始额度（可选）').value).toBe('');
    fireEvent.click(dialog.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(api.createUser).toHaveBeenCalledOnce());
    expect(api.createUser.mock.calls[0][0]).not.toHaveProperty('quota');
  });

  it('validates signed nonzero integers, reason, and current available before review', async () => {
    page();
    const dialog = await adjustment();
    preview(dialog, '100', 'correction');
    expect(dialog.getByText(/请输入带正负号/)).toBeTruthy();
    preview(dialog, '-401', 'correction');
    expect(dialog.getByText(/扣减超过当前/)).toBeTruthy();
    preview(dialog, '+10', ' ');
    expect(dialog.getByText(/请输入调整原因/)).toBeTruthy();
    expect(api.adjustUserQuota).not.toHaveBeenCalled();
  });

  it('requires confirmation after showing the signed change and before/after snapshot', async () => {
    api.adjustUserQuota.mockImplementation(async (id, payload) => ({
      success: true, data: { ...payload, user_id: id, quota: 900, remaining: 290, replayed: false },
    }));
    page();
    const dialog = await adjustment();
    preview(dialog, '-100', 'manual correction');
    expect(dialog.getByText(/1,000 → 900/)).toBeTruthy();
    expect(dialog.getByText('400 → 300')).toBeTruthy();
    expect(dialog.getByText('manual correction')).toBeTruthy();
    expect(api.adjustUserQuota).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: '返回修改' }));
    expect(api.adjustUserQuota).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: '预览额度调整' }));
    fireEvent.click(dialog.getByRole('button', { name: '确认额度调整' }));
    await dialog.findByText('290');
    expect(api.adjustUserQuota).toHaveBeenCalledWith('u-1', {
      delta: -100, reason: 'manual correction', operation_id: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
  });

  it('reopens an uncertain adjustment and retries the exact same operation and payload', async () => {
    api.adjustUserQuota.mockRejectedValueOnce(new Error('connection dropped')).mockImplementationOnce(async (id, payload) => ({
      success: true, data: { ...payload, user_id: id, quota: 1050, remaining: 450, replayed: true },
    }));
    page();
    const dialog = await adjustment();
    preview(dialog, '+50', 'one adjustment only');
    fireEvent.click(dialog.getByRole('button', { name: '确认额度调整' }));
    await dialog.findByText(/暂时无法确认结果/);
    fireEvent.click(dialog.getAllByRole('button', { name: '关闭' })[1]);
    const resumed = await adjustment('继续未确认的额度调整');
    expect(resumed.queryByRole('textbox')).toBeNull();
    fireEvent.click(resumed.getByRole('button', { name: '重试同一调整' }));
    await resumed.findByText(/已找回原调整结果/);
    expect(api.adjustUserQuota.mock.calls[1]).toEqual(api.adjustUserQuota.mock.calls[0]);
    expect(api.listUsers.mock.calls.length).toBeGreaterThan(1);
  });
});
