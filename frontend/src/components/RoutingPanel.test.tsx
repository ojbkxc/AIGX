import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { api } from '../api';
import RoutingPanel from './RoutingPanel';

vi.mock('../api', () => ({
  api: { getRoutingPolicy: vi.fn(), saveRoutingPolicy: vi.fn(), getRoutingDefaults: vi.fn() },
}));
vi.mock('./Toast', () => ({ useToast: () => vi.fn() }));

const initial = { success: true, data: {
  strategy: 'weighted', sticky: 'auto', revision: 'rev-1',
} } as Awaited<ReturnType<typeof api.getRoutingPolicy>>;

beforeEach(() => { vi.resetAllMocks(); });

it('blocks stale basic strategy changes and preserves the form', async () => {
  vi.mocked(api.getRoutingPolicy).mockResolvedValue(initial);
  vi.mocked(api.saveRoutingPolicy).mockRejectedValueOnce(Object.assign(new Error('Conflict'), { status: 409 }));
  render(<RoutingPanel />);
  const roundRobin = await screen.findByRole('button', { name: '组内轮询' });
  fireEvent.click(roundRobin);
  fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
  expect(api.saveRoutingPolicy).not.toHaveBeenCalled();
  const modal = screen.getByRole('dialog', { name: '确认修改基础策略' });
  fireEvent.click(within(modal).getByRole('button', { name: '保存更改' }));
  await waitFor(() => expect(api.saveRoutingPolicy).toHaveBeenCalledWith(expect.objectContaining({
    expected_revision: 'rev-1', strategy: 'round_robin',
  })));
  await screen.findByRole('alert');
  expect(roundRobin.getAttribute('aria-pressed')).toBe('true');
  expect((screen.getByRole('button', { name: '保存更改' }) as HTMLButtonElement).disabled).toBe(true);
});

it('loads defaults as a draft without replacing the server revision', async () => {
  vi.mocked(api.getRoutingPolicy).mockResolvedValue({ ...initial, data: { ...initial.data!, strategy: 'round_robin' } });
  vi.mocked(api.getRoutingDefaults).mockResolvedValue({ success: true, data: { strategy: 'weighted', sticky: 'auto', breaker: initial.data!.breaker, scheduler_weights: initial.data!.scheduler_weights } });
  vi.mocked(api.saveRoutingPolicy).mockResolvedValue(initial);
  render(<RoutingPanel />);
  fireEvent.click(await screen.findByRole('button', { name: '恢复默认' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '加权随机' }).getAttribute('aria-pressed')).toBe('true'));
  fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '保存更改' }));
  await waitFor(() => expect(api.saveRoutingPolicy).toHaveBeenCalledWith(expect.objectContaining({ expected_revision: 'rev-1', strategy: 'weighted' })));
});
