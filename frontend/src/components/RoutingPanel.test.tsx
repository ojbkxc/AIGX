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

const prefixSwitch = async (): Promise<HTMLInputElement> =>
  (await screen.findByRole('switch', { name: '供应商后缀模型名' })) as HTMLInputElement;

const reviewChanges = (): HTMLElement => {
  fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
  return screen.getByRole('dialog', { name: '确认修改基础策略' });
};

it('defaults a missing prefix flag to off and persists only confirmed changes, including an explicit false', async () => {
  const enabled = { ...initial, data: { ...initial.data!, revision: 'rev-2', provider_prefixed_models: true } };
  const disabled = { ...initial, data: { ...initial.data!, revision: 'rev-3', provider_prefixed_models: false } };
  vi.mocked(api.getRoutingPolicy).mockResolvedValue(initial);
  vi.mocked(api.saveRoutingPolicy).mockResolvedValueOnce(enabled).mockResolvedValueOnce(disabled);
  render(<RoutingPanel />);

  const toggle = await prefixSwitch();
  expect(toggle.checked).toBe(false);
  expect(screen.getByText(/仅支持 Chat Completions；按渠道协议类型选路/)).toBeTruthy();
  fireEvent.click(toggle);
  const enable = reviewChanges();
  expect(within(enable).getByText('开启供应商后缀模型名，仅用于 Chat Completions，兼容旧前缀调用。')).toBeTruthy();
  expect(api.saveRoutingPolicy).not.toHaveBeenCalled();
  fireEvent.click(within(enable).getByRole('button', { name: '保存更改' }));
  await waitFor(() => expect(api.saveRoutingPolicy).toHaveBeenNthCalledWith(1, expect.objectContaining({
    expected_revision: 'rev-1', provider_prefixed_models: true,
  })));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(toggle.checked).toBe(true);

  fireEvent.click(toggle);
  const disable = reviewChanges();
  expect(within(disable).getByText('关闭供应商后缀模型名。原模型名保持可用。')).toBeTruthy();
  fireEvent.click(within(disable).getByRole('button', { name: '保存更改' }));
  await waitFor(() => expect(api.saveRoutingPolicy).toHaveBeenNthCalledWith(2, expect.objectContaining({
    expected_revision: 'rev-2', provider_prefixed_models: false,
  })));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(toggle.checked).toBe(false);
});

it('hydrates an enabled prefix flag, but omits it from unrelated saves', async () => {
  const enabled = { ...initial, data: { ...initial.data!, provider_prefixed_models: true } };
  vi.mocked(api.getRoutingPolicy).mockResolvedValue(enabled);
  vi.mocked(api.saveRoutingPolicy).mockResolvedValue({
    ...enabled, data: { ...enabled.data, revision: 'rev-2', strategy: 'round_robin' },
  });
  render(<RoutingPanel />);

  const toggle = await prefixSwitch();
  expect(toggle.checked).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '组内轮询' }));
  fireEvent.click(within(reviewChanges()).getByRole('button', { name: '保存更改' }));
  await waitFor(() => expect(api.saveRoutingPolicy).toHaveBeenCalledTimes(1));
  expect(vi.mocked(api.saveRoutingPolicy).mock.calls[0][0]).not.toHaveProperty('provider_prefixed_models');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(toggle.checked).toBe(true);
});

it('leaves prefix changes read-only when the admin configuration request is forbidden', async () => {
  vi.mocked(api.getRoutingPolicy).mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 }));
  render(<RoutingPanel />);

  const toggle = await prefixSwitch();
  expect(toggle.disabled).toBe(true);
  expect((await screen.findByRole('alert')).textContent).toBe('Forbidden');
  fireEvent.click(screen.getByRole('button', { name: '保存更改' }));
  expect(api.saveRoutingPolicy).not.toHaveBeenCalled();
});
