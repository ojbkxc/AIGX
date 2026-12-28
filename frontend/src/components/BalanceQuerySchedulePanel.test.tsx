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
  disabledMode: 'throttle' as const,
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
