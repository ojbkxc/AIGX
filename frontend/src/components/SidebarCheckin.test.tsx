import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import i18n from 'i18next';
import { i18nReady } from '../i18n';
import SidebarCheckin from './SidebarCheckin';

const mocks = vi.hoisted(() => ({ checkinStatus: vi.fn(), doCheckin: vi.fn(), getToken: vi.fn() }));
vi.mock('../api/endpoints/tickets', () => ({ endpoints: mocks }));
vi.mock('../api/auth-session', () => ({ getToken: mocks.getToken }));

const eligible = { success: true, data: { enabled: true, checked_today: false, completed_calls: 3, required_calls: 3, eligible: true } };
const checked = { success: true, data: { enabled: true, checked_today: true } };
const locked = { success: true, data: { ...eligible.data, completed_calls: 2, eligible: false } };
const token = 'fixture-a';
const renderShortcut = (open = true) => {
  const client = new QueryClient();
  const onNavigate = vi.fn();
  const tree = (visible: boolean) => <QueryClientProvider client={client}>
    <MemoryRouter><SidebarCheckin open={visible} onNavigate={onNavigate} /></MemoryRouter>
  </QueryClientProvider>;
  const ui = render(tree(open));
  return { ...ui, setOpen: (visible: boolean) => ui.rerender(tree(visible)), onNavigate };
};

beforeEach(async () => {
  await i18nReady;
  await i18n.changeLanguage('zh');
  vi.resetAllMocks();
  mocks.getToken.mockReturnValue(token);
  mocks.checkinStatus.mockResolvedValue(eligible);
});

describe('Avatar daily check-in shortcut', () => {
  it('queries only on open, claims once, keeps focus, then routes from the same row', async () => {
    let finish!: (value: unknown) => void;
    mocks.doCheckin.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const ui = renderShortcut(false);
    expect(mocks.checkinStatus).not.toHaveBeenCalled();
    ui.setOpen(true);
    const row = screen.getByRole<HTMLButtonElement>('button', { name: '每日签到' });
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(row.getAttribute('data-eligible')).toBe('false');
    await waitFor(() => expect(row.getAttribute('data-eligible')).toBe('true'));
    expect(mocks.checkinStatus).toHaveBeenCalledWith(expect.objectContaining({ eligibility: true }));
    row.focus();
    fireEvent.click(row);
    fireEvent.click(row);
    expect(mocks.doCheckin).toHaveBeenCalledTimes(1);
    expect(row.getAttribute('aria-disabled')).toBe('true');
    await act(async () => finish({ success: true, data: { quota_awarded: 100 } }));
    expect(row.getAttribute('data-eligible')).toBe('false');
    expect(row.getAttribute('aria-disabled')).toBeNull();
    expect(document.activeElement).toBe(row);
    fireEvent.click(row);
    expect(ui.onNavigate).toHaveBeenCalledTimes(1);
    expect(mocks.doCheckin).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['locked', locked, '成功调用 2/3 次'],
    ['legacy', { success: true, data: { enabled: true, checked_today: false, required_calls: 3, count: 12 } }, '暂无法确认签到资格'],
    ['inconsistent', { success: true, data: { ...eligible.data, completed_calls: 2 } }, '暂无法确认签到资格'],
    ['failed', { success: false }, '无法读取签到状态。'],
  ])('%s status is not treated as eligible', async (_, response, description) => {
    mocks.checkinStatus.mockResolvedValue(response);
    const ui = renderShortcut();
    expect(await screen.findByText(description)).toBeTruthy();
    const row = screen.getByRole('button', { name: '每日签到' });
    expect(row.getAttribute('data-eligible')).toBe('false');
    fireEvent.click(row);
    expect(ui.onNavigate).toHaveBeenCalledTimes(1);
    expect(mocks.doCheckin).not.toHaveBeenCalled();
  });

  it('reconciles an uncertain result via status without retrying the claim', async () => {
    mocks.checkinStatus.mockResolvedValueOnce(eligible).mockResolvedValueOnce(checked);
    mocks.doCheckin.mockRejectedValue(new Error('connection interrupted'));
    renderShortcut();
    const row = screen.getByRole('button', { name: '每日签到' });
    await waitFor(() => expect(row.getAttribute('data-eligible')).toBe('true'));
    fireEvent.click(row);
    await screen.findByText('今日已签');
    expect(row.getAttribute('data-eligible')).toBe('false');
    expect(mocks.doCheckin).toHaveBeenCalledTimes(1);
    expect(mocks.checkinStatus).toHaveBeenCalledTimes(2);
  });

  it('does not transfer a stale eligible state to another session', async () => {
    let finish!: (value: unknown) => void;
    mocks.checkinStatus.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValueOnce(locked);
    const ui = renderShortcut();
    await waitFor(() => expect(mocks.checkinStatus).toHaveBeenCalledTimes(1));
    mocks.getToken.mockReturnValue('fixture-b');
    ui.setOpen(true);
    await screen.findByText('成功调用 2/3 次');
    await act(async () => finish(eligible));
    expect(screen.getByRole('button', { name: '每日签到' }).getAttribute('data-eligible')).toBe('false');
    expect(screen.queryByText('成功调用 3/3 次')).toBeNull();
  });
});
