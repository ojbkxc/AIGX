import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  HiddenAccountsEntry, HiddenAccountsNotice, hiddenCounts, hiddenInFilter, HIDDEN_FILTERS,
} from './HiddenAccountsDrawer';
import type { Account } from './types';

afterEach(cleanup);

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
  }),
}));

const lock = { id: 'plugin-a', version: '1.0.0', target: 'wasm32-unknown-unknown', archive_sha256: 'a'.repeat(64), archive_bytes: 2, catalog_sha256: 'b'.repeat(64) };
const account = (id: string, over: Partial<Account> = {}): Account => ({
  id, tenant_id: 'default', provider: 'CodeArts', source_lock: lock,
  revision: 1, generation: 1, status: 'active',
  credential: { present: true, version: 1, updated_at_ms: 1, expires_at_ms: null },
  dispatch: { eligible: true, reason: 'eligible', tenant_id: 'default', account_id: id, provider: 'CodeArts', generation: 1 },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
  ...over,
});

const rows = [
  { account: account('a', { label: '主号' }), reason: 'uninstalled' as const },
  { account: account('b'), reason: 'uninstalled' as const },
  { account: account('c'), reason: 'disabled' as const },
  { account: account('d'), reason: 'inactivePin' as const },
];

it('buckets hidden accounts by reason and filters against the real reason', () => {
  expect(hiddenCounts(rows)).toEqual({ all: 4, uninstalled: 2, disabled: 1, inactivePin: 1 });
  expect(rows.filter(row => hiddenInFilter(row, 'uninstalled'))).toHaveLength(2);
  expect(rows.filter(row => hiddenInFilter(row, 'all'))).toHaveLength(4);
  expect(HIDDEN_FILTERS.map(item => item.value)).toEqual(['all', 'uninstalled', 'disabled', 'inactivePin']);
});

it('has no entry button when every account is visible', () => {
  render(<HiddenAccountsEntry hidden={[]} onOpen={vi.fn()} />);
  expect(screen.queryByRole('button', { name: /未显示账号/ })).toBeNull();
});

it('shows the count, then filters segments by reason with per-segment counts', () => {
  render(<HiddenAccountsNotice hidden={rows} onRefreshStatus={vi.fn()} />);
  // 入口：默认只露「未显示账号」标题 + 共 4 个（不先打开抽屉）
  const entry = screen.getByRole('button', { name: /未显示账号/ });
  expect(entry.textContent).toContain('4');
  expect(screen.queryByRole('group', { name: '按未显示原因筛选' })).toBeNull();
  fireEvent.click(entry);
  const segments = screen.getByRole('group', { name: '按未显示原因筛选' });
  expect(within(segments).getByRole('button', { name: /未安装/ }).textContent).toContain('2');
  expect(within(segments).getByRole('button', { name: /已停用/ }).textContent).toContain('1');
  // 默认「全部」：四行都在，每行带原因与账号状态
  expect(screen.getByText('主号')).toBeTruthy();
  expect(screen.getAllByText(/来源插件已卸载/)).toHaveLength(2);
  expect(screen.getByText(/当前启用的插件与账号绑定的原包不一致/)).toBeTruthy();
  fireEvent.click(within(segments).getByRole('button', { name: /已停用/ }));
  expect(screen.queryByText('主号')).toBeNull();
  expect(screen.getAllByText(/来源插件已停用/)).toHaveLength(1);
  expect(screen.getByText(/plugin-a@1\.0\.0/)).toBeTruthy();
});

it('refreshes plugin status in place and never claims success when it fails', async () => {
  const onRefreshStatus = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
  render(<HiddenAccountsNotice hidden={rows} onRefreshStatus={onRefreshStatus} />);
  fireEvent.click(screen.getByRole('button', { name: /未显示账号/ }));
  fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
  expect(await screen.findByText(/刷新插件状态失败/)).toBeTruthy();
  expect(onRefreshStatus).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
  expect(onRefreshStatus).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/刷新插件状态失败/)).toBeNull();
});

it('unlocks refresh and shows failure after a StrictMode remount', async () => {
  const refresh = vi.fn().mockRejectedValueOnce(new Error('offline'));
  render(<StrictMode><HiddenAccountsNotice hidden={rows} onRefreshStatus={refresh} /></StrictMode>);
  fireEvent.click(screen.getByRole('button', { name: /未显示账号/ }));
  fireEvent.click(screen.getByRole('button', { name: '刷新状态' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect((screen.getByRole('button', { name: '刷新状态' }) as HTMLButtonElement).disabled).toBe(false);
});

it('uses real account profiles and preserves a masked account ordinal under a reason filter', () => {
  const hidden = [
    rows[0],
    { account: account('exact-account-id', { display_profile: { nickname: 'Real hidden profile' } }), reason: 'disabled' as const },
  ];
  const onRefreshStatus = vi.fn();
  const view = render(<HiddenAccountsNotice hidden={hidden} onRefreshStatus={onRefreshStatus} masked={false} />);
  fireEvent.click(screen.getByRole('button', { name: /未显示账号/ }));
  expect(screen.getByText('Real hidden profile')).toBeTruthy();
  view.rerender(<HiddenAccountsNotice hidden={hidden} onRefreshStatus={onRefreshStatus} masked />);
  expect(screen.queryByText('Real hidden profile')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /已停用/ }));
  expect(screen.getByText('•••• · #2')).toBeTruthy();
  expect(screen.queryByText('•••• · #1')).toBeNull();
});
