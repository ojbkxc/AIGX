import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18n, { i18nReady } from '../i18n';
import BalanceQuerySchedulePanel from './BalanceQuerySchedulePanel';

const apiMock = vi.hoisted(() => ({
  getUsageSchedule: vi.fn(),
  updateUsageSchedule: vi.fn(),
}));
vi.mock('../api', () => ({ api: apiMock }));
vi.mock('../components/Toast', () => ({ useToast: () => () => {} }));

const BASE = {
  activeRecheckEnabled: true,
  activeWindowMinutes: 10,
  activeRecheckSeconds: 60,
  activeSettleSeconds: 10,
  idleThrottleEnabled: true,
  idleMinIntervalMinutes: 10,
  sharedEgressIdleMinMinutes: 15,
  workerAvailable: true,
  disabledMode: 'skip' as const,
  disabledMinIntervalMinutes: 20,
  sharedEgressStaggerEnabled: true,
  sharedEgressStaggerSeconds: 10,
};

describe('BalanceQuerySchedulePanel', () => {
  beforeEach(async () => {
    await i18nReady;
    localStorage.clear();
    localStorage.setItem('i18n_lang', 'zh');
    await i18n.changeLanguage('zh');
    apiMock.getUsageSchedule.mockReset();
    apiMock.updateUsageSchedule.mockReset();
    apiMock.getUsageSchedule.mockResolvedValue({ ...BASE });
    apiMock.updateUsageSchedule.mockImplementation(async (patch: Partial<typeof BASE>) => ({ ...BASE, ...patch }));
  });
  afterEach(cleanup);

  it.each([undefined, false])('does not write without explicit worker support (%s)', async workerAvailable => {
    apiMock.getUsageSchedule.mockResolvedValueOnce({ ...BASE, workerAvailable });
    render(<BalanceQuerySchedulePanel />);
    await screen.findByText(/当前部署未启用全局额度查询调度/);
    expect(screen.queryByRole('button', { name: '保存更改' })).toBeNull();
    expect(apiMock.updateUsageSchedule).not.toHaveBeenCalled();
  });

  it('validates shared idle floors and sends only that field, with disabled accounts locked to skip', async () => {
    render(<BalanceQuerySchedulePanel />);
    const input = await screen.findByLabelText('同出口空闲最小间隔（分钟）');
    const save = screen.getByRole('button', { name: '保存更改' }) as HTMLButtonElement;
    expect(screen.queryByLabelText('禁用账号策略')).toBeNull();
    for (const value of ['', '1.5', '1441']) {
      fireEvent.change(input, { target: { value } });
      expect(save.disabled).toBe(true);
    }
    fireEvent.change(input, { target: { value: '40' } });
    fireEvent.click(save);
    await waitFor(() => expect(apiMock.updateUsageSchedule).toHaveBeenCalledWith({ sharedEgressIdleMinMinutes: 40 }));
    expect(apiMock.updateUsageSchedule).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft if a successful HTTP response did not confirm the change', async () => {
    apiMock.updateUsageSchedule.mockResolvedValueOnce({ ...BASE });
    render(<BalanceQuerySchedulePanel />);
    const input = await screen.findByLabelText('落账缓冲（秒）') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await screen.findByText('服务端未确认调度变更，请重新读取。');
    expect(input.value).toBe('0');
    expect(apiMock.updateUsageSchedule).toHaveBeenCalledWith({ activeSettleSeconds: 0 });
  });

  it('previews all three A2A presets without a write and keeps thresholds in fixed mode', async () => {
    render(<BalanceQuerySchedulePanel />);
    const preset = (name: string) => screen.getByRole('button', { name });
    const balanced = await screen.findByRole('button', { name: '智能调度' });
    expect(balanced.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(preset('防风控优先'));
    expect((screen.getByLabelText('同出口空闲最小间隔（分钟）') as HTMLInputElement).value).toBe('30');
    expect((screen.getByLabelText('错峰最小间隔（秒）') as HTMLInputElement).value).toBe('20');
    fireEvent.click(preset('固定间隔'));
    expect((screen.getByLabelText('同出口空闲最小间隔（分钟）') as HTMLInputElement).value).toBe('30');
    expect(preset('固定间隔').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(preset('撤销修改'));
    expect(balanced.getAttribute('aria-pressed')).toBe('true');
    expect((preset('保存更改') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(preset('防风控优先'));
    expect(apiMock.updateUsageSchedule).not.toHaveBeenCalled();
    fireEvent.click(preset('保存更改'));
    await waitFor(() => expect(apiMock.updateUsageSchedule).toHaveBeenCalledWith({
      activeRecheckSeconds: 120, idleMinIntervalMinutes: 20, sharedEgressIdleMinMinutes: 30, sharedEgressStaggerSeconds: 20,
    }));
  });

  it('loads backend config into fields', async () => {
    render(<BalanceQuerySchedulePanel />);
    const input = await screen.findByLabelText('近期判定窗口（分钟）') as HTMLInputElement;
    expect(input.value).toBe('10');
    expect(apiMock.getUsageSchedule).toHaveBeenCalledTimes(1);
  });

  it('submits only changed fields and disables save until dirty', async () => {
    render(<BalanceQuerySchedulePanel />);
    const input = await screen.findByLabelText('近期判定窗口（分钟）') as HTMLInputElement;
    const saveBtn = screen.getByRole('button', { name: '保存更改' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    fireEvent.change(input, { target: { value: '45' } });
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(apiMock.updateUsageSchedule).toHaveBeenCalledWith({ activeWindowMinutes: 45 }));
  });

  it('shows error and keeps draft when save fails (no fake success)', async () => {
    apiMock.updateUsageSchedule.mockRejectedValue(new Error('backend rejected'));
    render(<BalanceQuerySchedulePanel />);
    const input = await screen.findByLabelText('近期判定窗口（分钟）') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
    await screen.findByText('backend rejected');
    expect((screen.getByLabelText('近期判定窗口（分钟）') as HTMLInputElement).value).toBe('30');
  });
});
