import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../api';
import ProviderGroupsColumn from './ProviderGroupsColumn';

vi.mock('./useSupplyRoutingModels', () => ({
  useSupplyRoutingModels: () => ({ status: 'ready', models: [] }),
}));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('reorders visible groups by keyboard locally, keeps focus and locks filtering', async () => {
  const data = ['openai_compatible', 'anthropic', 'gemini'].map(id => ({ id, channel_type: id, name: id, status: 'enabled', models: [], priority: 0, weight: 1 }));
  vi.spyOn(api, 'listChannels').mockResolvedValue({ success: true, page: 1, page_size: 0, total: data.length, data } as Awaited<ReturnType<typeof api.listChannels>>);
  const patch = vi.spyOn(api, 'patchChannel');
  const join = vi.fn();
  const { container } = render(<MemoryRouter><ProviderGroupsColumn canJoinScope joinedProviders={[]} onJoinScope={join} modelFilter="" onModelFilterChange={vi.fn()} locked={false} /></MemoryRouter>);
  await screen.findAllByRole('button', { name: /显示顺序/ });
  const ids = () => [...container.querySelectorAll<HTMLElement>('[data-route-sort]')].map(el => el.dataset.routeSort);
  const before = ids();
  const handle = screen.getAllByRole('button', { name: /显示顺序/ })[0] as HTMLButtonElement;
  handle.focus();
  fireEvent.keyDown(handle, { key: 'ArrowDown', altKey: true });
  expect(ids()).toEqual([before[1], before[0], before[2]]);
  expect(document.activeElement).toBe(handle);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'openai_compatible' } });
  expect((screen.getByRole('button', { name: /显示顺序/ }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
  expect(ids()).toEqual([before[1], before[0], before[2]]);
  expect(patch).not.toHaveBeenCalled();
  expect(join).not.toHaveBeenCalled();
});

it('shows same-provider, same-name enabled supply channels as distinct account rows on entry', async () => {
  const data = ['supply-a', 'supply-b', 'supply-c'].map(id => ({
    id, channel_type: 'openai_compatible', name: 'Primary', status: id === 'supply-c' ? 'disabled' : 'enabled', models: [], priority: 0, weight: 1,
  }));
  vi.spyOn(api, 'listChannels').mockResolvedValue({ success: true, page: 1, page_size: 0, total: data.length, data } as Awaited<ReturnType<typeof api.listChannels>>);
  const patch = vi.spyOn(api, 'patchChannel');
  const join = vi.fn();
  render(<MemoryRouter><ProviderGroupsColumn canJoinScope joinedProviders={[]} onJoinScope={join} modelFilter="" onModelFilterChange={vi.fn()} locked={false} /></MemoryRouter>);
  await screen.findByText('supply-a');
  expect(screen.getByText('supply-b')).toBeTruthy();
  expect(screen.queryByText('supply-c')).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: '显示已停用供应渠道' }));
  expect(screen.getByText('supply-c')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '折叠全部' }));
  expect(screen.getByText('supply-a').closest('[hidden]')).toBeTruthy();
  expect(patch).not.toHaveBeenCalled();
  expect(join).not.toHaveBeenCalled();
});
