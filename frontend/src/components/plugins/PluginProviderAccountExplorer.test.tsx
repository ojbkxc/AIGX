import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { PluginProviderAccountExplorer } from './PluginProviderAccountExplorer';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const accounts = [
  { id: 'one', provider: 'WB', status: 'active' },
  { id: 'two', provider: 'WB', status: 'revoked' },
  { id: 'three', provider: 'CodeArts', status: 'active' },
] as const;
const view = (rows: readonly (typeof accounts)[number][]) =>
  <PluginProviderAccountExplorer accounts={rows}>{row => <li key={row.id}>{row.id}</li>}</PluginProviderAccountExplorer>;

it('combines supplier and authorization filters without changing row order, and resets both', () => {
  render(view(accounts));
  fireEvent.change(screen.getByRole('combobox', { name: /供应商筛选/ }), { target: { value: 'WB' } });
  fireEvent.change(screen.getByRole('combobox', { name: /^状态/ }), { target: { value: 'revoked' } });
  expect(screen.getAllByRole('listitem').map(item => item.textContent)).toEqual(['two']);
  expect(screen.getByRole('status').textContent).toContain('1 / 3');
  fireEvent.click(screen.getByRole('button', { name: '重置' }));
  expect(screen.getAllByRole('listitem').map(item => item.textContent)).toEqual(['one', 'two', 'three']);
});

it('does not silently broaden a selected supplier when a refresh removes it', () => {
  const { rerender } = render(view(accounts));
  fireEvent.change(screen.getByRole('combobox', { name: /供应商筛选/ }), { target: { value: 'WB' } });
  rerender(view([accounts[2]]));
  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.getByText('没有匹配的上游账号。')).toBeTruthy();
  rerender(view([]));
  expect(screen.getByText('暂无插件上游账号。')).toBeTruthy();
});

it('keeps supplier selection while collapsed and lets mobile users reset it', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  try {
    render(view(accounts));
    const toggle = screen.getByRole('button', { name: '筛选' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    fireEvent.change(screen.getByRole('combobox', { name: /供应商筛选/ }), { target: { value: 'WB' } });
    fireEvent.click(toggle);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: '重置高级筛选' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
  } finally {
    vi.unstubAllGlobals();
  }
});
