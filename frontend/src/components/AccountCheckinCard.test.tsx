import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import AccountCheckinCard from './AccountCheckinCard';

const mocks = vi.hoisted(() => ({ checkinStatus: vi.fn(), doCheckin: vi.fn() }));
vi.mock('../api', () => ({ api: mocks }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const enabled = (checked_today: boolean) => ({
  success: true, data: { enabled: true, min_quota: 100, max_quota: 100, checked_today },
});

it('claims only from an explicit click and disables a repeat after credit', async () => {
  mocks.checkinStatus.mockResolvedValueOnce(enabled(false)).mockResolvedValue(enabled(true));
  mocks.doCheckin.mockResolvedValue({ success: true, data: { quota_awarded: 100 } });
  const refreshAccount = vi.fn();
  render(<AccountCheckinCard focus={false} onClaim={refreshAccount} />);

  const button = await screen.findByRole('button', { name: '立即签到' });
  expect(mocks.doCheckin).not.toHaveBeenCalled();
  fireEvent.click(button);
  fireEvent.click(button);
  expect((await screen.findByRole<HTMLButtonElement>('button', { name: '今日已签' })).disabled).toBe(true);
  expect(mocks.doCheckin).toHaveBeenCalledTimes(1);
  expect(refreshAccount).toHaveBeenCalledTimes(1);
});

it('shows disabled without posting a reward', async () => {
  mocks.checkinStatus.mockResolvedValue({ success: false });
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
