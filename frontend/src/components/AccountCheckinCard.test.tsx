import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import AccountCheckinCard from './AccountCheckinCard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values: Record<string, string> = {}) => key.replace(/{{(\w+)}}/g, (_, name: string) => values[name] ?? ''),
    i18n: { language: 'zh' },
  }),
}));

const mocks = vi.hoisted(() => ({ checkinStatus: vi.fn(), doCheckin: vi.fn() }));
vi.mock('../api', () => ({ api: mocks }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const enabled = (checked_today: boolean) => ({
  success: true, data: { enabled: true, min_quota: 100, max_quota: 100, checked_today, completed_calls: 3, required_calls: 3, eligible: true },
});

it('claims only from an explicit click and disables a repeat after credit', async () => {
  mocks.checkinStatus.mockResolvedValueOnce(enabled(false)).mockResolvedValue(enabled(true));
  mocks.doCheckin.mockResolvedValue({ success: true, data: { quota_awarded: 100 } });
  const refreshAccount = vi.fn();
  render(<AccountCheckinCard focus={false} onClaim={refreshAccount} />);

  const button = await screen.findByRole('button', { name: '立即签到' });
  expect(mocks.doCheckin).not.toHaveBeenCalled();
  expect(screen.queryByText('每天签到可领取 100 额度。')).toBeNull();
  fireEvent.click(button);
  fireEvent.click(button);
  expect((await screen.findByRole<HTMLButtonElement>('button', { name: '今日已签' })).disabled).toBe(true);
  expect(mocks.doCheckin).toHaveBeenCalledTimes(1);
  expect(refreshAccount).toHaveBeenCalledTimes(1);
});

it('shows disabled without posting a reward', async () => {
  mocks.checkinStatus.mockResolvedValue({ success: false, message: '签到功能未启用' });
  render(<AccountCheckinCard focus={false} onClaim={vi.fn()} />);
  expect(await screen.findByText('签到功能未启用')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '立即签到' })).toBeNull();
  expect(mocks.doCheckin).not.toHaveBeenCalled();
});

it('does not announce a credit on a rejected or duplicate claim', async () => {
  mocks.checkinStatus.mockResolvedValueOnce(enabled(false)).mockResolvedValue(enabled(true));
  mocks.doCheckin.mockResolvedValue({ success: false });
  const refreshAccount = vi.fn();
  render(<AccountCheckinCard focus={false} onClaim={refreshAccount} />);
  fireEvent.click(await screen.findByRole('button', { name: '立即签到' }));
  await screen.findByRole('button', { name: '今日已签' });
  expect(refreshAccount).not.toHaveBeenCalled();
});

it('keeps check-in manual and shows the missing call count on a denied click', async () => {
  mocks.checkinStatus.mockResolvedValue({
    success: true,
    data: { enabled: true, min_quota: 85, max_quota: 125, checked_today: false, completed_calls: 3, required_calls: 3, eligible: true },
  });
  mocks.doCheckin.mockResolvedValueOnce({
    success: false,
    data: { code: 'insufficient_daily_calls', completed_calls: 2, required_calls: 3 },
  }).mockResolvedValueOnce({ success: true, data: { quota_awarded: 117 } });
  const refreshAccount = vi.fn();
  render(<AccountCheckinCard focus={false} onClaim={refreshAccount} />);
  const button = await screen.findByRole<HTMLButtonElement>('button', { name: '立即签到' });
  expect(screen.getByText('当天成功调用满 3 次后，可手动签到。')).toBeTruthy();
  expect(screen.queryByText(/85|125/)).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(button);
  expect((await screen.findByRole('alert')).textContent).toBe('今日已成功调用 2 次，还差 1 次即可签到。');
  expect(refreshAccount).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: '立即签到' }).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: '立即签到' }));
  expect(await screen.findByText('已领取 117 额度。')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(refreshAccount).toHaveBeenCalledTimes(1);
});

it('can display and claim when the public response does not include configured reward limits', async () => {
  mocks.checkinStatus.mockResolvedValue({ success: true, data: { enabled: true, checked_today: false, completed_calls: 3, required_calls: 3, eligible: true } });
  mocks.doCheckin.mockResolvedValue({ success: true, data: { quota_awarded: 117 } });
  render(<AccountCheckinCard focus={false} onClaim={vi.fn()} />);
  const button = await screen.findByRole<HTMLButtonElement>('button', { name: '立即签到' });
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  expect(await screen.findByText('已领取 117 额度。')).toBeTruthy();
});

it.each([false, true])('does not submit before eligibility is confirmed (contradictory: %s)', async (contradictory) => {
  mocks.checkinStatus.mockResolvedValueOnce({ success: true, data: {
    enabled: true, checked_today: false, completed_calls: 2, required_calls: 3, eligible: contradictory,
  } }).mockResolvedValue(enabled(false));
  render(<AccountCheckinCard focus={false} onClaim={vi.fn()} />);
  const button = await screen.findByRole<HTMLButtonElement>('button', { name: '立即签到' });
  expect(button.disabled).toBe(true);
  expect(screen.getByText(contradictory ? '暂无法确认签到资格' : '成功调用 2/3 次')).toBeTruthy();
  fireEvent.click(button);
  expect(mocks.doCheckin).not.toHaveBeenCalled();
  fireEvent.focus(window);
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: '立即签到' }).disabled).toBe(false));
  expect(mocks.doCheckin).not.toHaveBeenCalled();
});
