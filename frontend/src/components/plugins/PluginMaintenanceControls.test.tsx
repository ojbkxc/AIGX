import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { PluginMaintenanceControls } from './PluginMaintenanceControls';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

it('keeps all scopes separate and does not infer scheduling or expose unsupported actions', () => {
  render(<PluginMaintenanceControls />);
  expect(screen.getAllByRole('region')).toHaveLength(3);
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByText(/下次执行/)).toBeNull();
  expect(screen.queryByText(/最近执行结果/)).toBeNull();
});

it('runs only explicit scoped actions and shows retry only for a supported failure', () => {
  const setEnabled = vi.fn();
  const retry = vi.fn();
  const at = '2026-12-20T12:30:00Z';
  render(<PluginMaintenanceControls
    preferences={{ nativeDirectory: { enabled: true, schedule: '0 * * * * UTC', nextAt: at }, magpieInstalled: { enabled: false, schedule: '0 0 * * * UTC', nextAt: at } }}
    results={{ magpieCatalog: { outcome: 'failure', at, reason: 'timeout' }, nativeDirectory: { outcome: 'success', at } }}
    actions={{ nativeDirectory: { setEnabled, retry }, magpieCatalog: { retry }, magpieInstalled: { setEnabled, pending: true } }}
  />);
  expect(setEnabled).not.toHaveBeenCalled();
  expect(retry).not.toHaveBeenCalled();
  expect(screen.getAllByText(/下次执行/)).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: '重试' })).toHaveLength(1);
  const installed = within(screen.getByRole('region', { name: 'Magpie 已安装版本检查' }));
  expect((installed.getByRole('button') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '停用自动执行' }));
  expect(setEnabled).toHaveBeenCalledWith(false);
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(retry).toHaveBeenCalledTimes(1);
});
