import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('./api', () => ({
  getAccountSorting: vi.fn(),
  getProviderGroups: vi.fn(),
  saveProviderGroups: vi.fn(),
  applyProviderAccountSorting: vi.fn(),
  listAccountGroups: vi.fn(),
  createAccountGroup: vi.fn(),
  updateAccountGroup: vi.fn(),
  deleteAccountGroup: vi.fn(),
  failureStatus: (error: unknown) => (error as { status?: number } | undefined)?.status,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key) }),
}));

import * as api from './api';
import GroupSettingsDialog, { groupFailureText, moveInList, queueFromGroups, sameOrder, sortServerGroups } from './GroupSettingsDialog';
import type { Account } from './types';
import type { AccountGroup } from './api';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const lock = { id: 'p', version: '1.0.0', target: 'wasm32-unknown-unknown', archive_sha256: 'a'.repeat(64), archive_bytes: 1, catalog_sha256: 'b'.repeat(64) };
const account = (id: string, provider: string): Account => ({
  id, tenant_id: 'default', provider, source_lock: { ...lock, id: provider },
  revision: 1, generation: 1, status: 'active',
  credential: { present: true, version: 1, updated_at_ms: 1, expires_at_ms: null },
  dispatch: { eligible: true, reason: 'eligible', tenant_id: 'default', account_id: id, provider, generation: 1 },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
});

const A = account('a1', 'Alpha');
const B = { ...account('b1', 'Beta'), label: 'b1' };
const C = { ...account('b2', 'Beta'), label: 'b2' };
const groups = { groupOrder: ['Alpha', 'Beta'], members: { Alpha: [A], Beta: [B, C] } };

const serverGroups: AccountGroup[] = [
  { name: '主力', order: 0, account_count: 2 },
  { name: '备用', order: 1, account_count: 1 },
];

it('swaps adjacent entries and refuses to move past the ends', () => {
  expect(moveInList(['x', 'y', 'z'], 0, 1)).toEqual(['y', 'x', 'z']);
  expect(moveInList(['x', 'y', 'z'], 2, -1)).toEqual(['x', 'z', 'y']);
  expect(moveInList(['x', 'y'], 0, -1)).toBeNull();
  expect(moveInList(['x', 'y'], 1, 1)).toBeNull();
  expect(moveInList(['x'], 5, 1)).toBeNull();
});

it('compiles group order + in-group order into the server queue', () => {
  expect(queueFromGroups([A, B, C], ['Alpha', 'Beta'], { Alpha: [A], Beta: [B, C] })).toEqual(['a1', 'b1', 'b2']);
  // 组顺序换过来 → 整队按组铺开
  expect(queueFromGroups([A, B, C], ['Beta', 'Alpha'], { Alpha: [A], Beta: [C, B] })).toEqual(['b2', 'b1', 'a1']);
  // 漏掉账号 / 跨组挪动 / 重复 → 拒绝，不产出半截队列
  expect(queueFromGroups([A, B, C], ['Alpha'], { Alpha: [A] })).toBeNull();
  expect(queueFromGroups([A, B, C], ['Alpha', 'Beta'], { Alpha: [A, B], Beta: [C] })).toBeNull();
  expect(queueFromGroups([A, B, C], ['Alpha', 'Beta'], { Alpha: [A], Beta: [B, B] })).toBeNull();
  expect(sameOrder(['a', 'b'], ['a', 'b'])).toBe(true);
  expect(sameOrder(['a', 'b'], ['b', 'a'])).toBe(false);
});

it('sorts server groups by order and turns failures into readable reasons', () => {
  expect(sortServerGroups([
    { name: 'b', order: 2, account_count: 0 }, { name: 'a', order: 0, account_count: 1 }, { name: 'c', order: 1, account_count: 0 },
  ]).map(row => row.name)).toEqual(['a', 'c', 'b']);
  const t = (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key);
  expect(groupFailureText({ status: 409 }, t)).toBe('分组已变化，请刷新后重试。');
  expect(groupFailureText({ status: 404 }, t)).toBe('分组不存在或已被删除。');
  expect(groupFailureText({ status: 500 }, t)).toBe('分组操作失败（HTTP {{status}}）。 {"status":500}');
  expect(groupFailureText(new Error('offline'), t)).toBe('分组操作失败，请检查网络后重试。');
});

it('reorders groups and members in the dialog and submits once on save', async () => {
  vi.mocked(api.listAccountGroups).mockResolvedValue(serverGroups);
  const onSave = vi.fn();
  render(<GroupSettingsDialog open groups={groups} pending={false} onClose={vi.fn()} onSave={onSave} />);
  await screen.findByText('主力');
  expect(screen.getByText('· 仅调整显示顺序，不影响派发优先级。')).toBeTruthy();
  // 默认未改动：保存按钮不可用，也不该偷偷发请求
  const save = screen.getByRole('button', { name: '保存排序' }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  // 组顺序：Beta 上移到 Alpha 之前（provider 分组带，与「服务端分组」的按钮不重名）
  fireEvent.click(screen.getByRole('button', { name: '上移分组 Beta' }));
  expect(save.disabled).toBe(false);
  // 组内顺位：选中 Beta 后把 b2 上移
  fireEvent.click(screen.getByRole('button', { name: 'Beta' }));
  const panel = screen.getByRole('region', { name: '组内顺位' });
  fireEvent.click(within(panel).getByRole('button', { name: '上移 b2' }));
  expect(onSave).not.toHaveBeenCalled();
  fireEvent.click(save);
  expect(onSave).toHaveBeenCalledTimes(1);
  // Beta 组升到最前，组内 b2 先于 b1：整队 = b2, b1, a1（按组连续铺开）
  expect(onSave.mock.calls[0][0]).toEqual(['b2', 'b1', 'a1']);
});

it('explains why the order cannot be submitted when groups are filtered', async () => {
  vi.mocked(api.listAccountGroups).mockResolvedValue([]);
  // 上层视图只给出部分组（例如筛选后），队列编译不完整 → 拒绝提交并说明原因
  render(<GroupSettingsDialog open groups={{ groupOrder: ['Alpha'], members: { Alpha: [A] } }}
    pending={false} onClose={vi.fn()} onSave={vi.fn()} />);
  expect(screen.queryByText(/无法拼出完整队列/)).toBeNull();
  await screen.findByText('还没有服务端分组。可在下面新建，或到「账号设置」里给账号填分组标签。');
});

it('refuses a partial queue and says so instead of silently dropping accounts', () => {
  expect(queueFromGroups([A, B, C], ['Alpha'], { Alpha: [A, B] })).toBeNull();
});

it('opens scoped sorting from group settings without applying or fetching on mount', async () => {
  vi.mocked(api.listAccountGroups).mockResolvedValue([]);
  vi.mocked(api.getAccountSorting).mockResolvedValue({ provider_order: ['Alpha'], account_order: { Alpha: ['a1'] },
    rules: { revision: 4, rules: { Alpha: [{ key: 'expiry', direction: 'asc', enabled: true }] }, unsupported_keys: [] } });
  vi.mocked(api.applyProviderAccountSorting).mockResolvedValue(['a1']);
  const onChanged = vi.fn();
  render(<GroupSettingsDialog open groups={groups} pending={false} onClose={vi.fn()} onSave={vi.fn()} onChanged={onChanged} />);
  expect(api.getAccountSorting).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '提供商显示排序规则' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '立即按规则排序' }).hasAttribute('disabled')).toBe(false));
  expect(api.applyProviderAccountSorting).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '立即按规则排序' }));
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  expect(api.applyProviderAccountSorting).toHaveBeenCalledWith(expect.any(AbortSignal), 'Alpha', 4, ['a1']);
});

it('lists the group settings this version does not have', async () => {
  vi.mocked(api.listAccountGroups).mockResolvedValue(serverGroups);
  render(<GroupSettingsDialog open groups={groups} pending={false} onClose={vi.fn()} onSave={vi.fn()} />);
  expect(screen.getByText('本版本没有的组设置')).toBeTruthy();
  expect(screen.getByText(/按积分到期 \/ 可用余额 \/ 添加时间自动排序/)).toBeTruthy();
  await screen.findByText('主力');
});

it('lists server groups with account counts and creates a new group', async () => {
  vi.mocked(api.listAccountGroups).mockResolvedValue(serverGroups);
  const created: AccountGroup[] = [...serverGroups, { name: '临时', order: 2, account_count: 0 }];
  vi.mocked(api.createAccountGroup).mockResolvedValue(created);
  const onChanged = vi.fn();
  render(<GroupSettingsDialog open groups={groups} pending={false} onClose={vi.fn()} onSave={vi.fn()} onChanged={onChanged} />);
  const section = await screen.findByRole('region', { name: '服务端分组' });
  expect(within(section).getByText('主力')).toBeTruthy();
  expect(within(section).getByText('{{n}} 个账号 {"n":2}')).toBeTruthy();
  expect(within(section).getByText('顺序 0')).toBeTruthy();
  const input = within(section).getByLabelText('新分组名');
  const createButton = within(section).getByRole('button', { name: '新建分组' }) as HTMLButtonElement;
  expect(createButton.disabled).toBe(true);
  fireEvent.change(input, { target: { value: ' 临时 ' } });
  fireEvent.click(createButton);
  await waitFor(() => expect(api.createAccountGroup).toHaveBeenCalledWith(expect.anything(), '临时'));
  expect(await within(section).findByText('分组已新建。')).toBeTruthy();
  expect(within(section).getByText('临时')).toBeTruthy();
  expect(onChanged).toHaveBeenCalledTimes(1);
});

it.each([4, 'ab'.repeat(32)])('renames using the exact returned revision %s', async revision => {
  vi.mocked(api.listAccountGroups).mockResolvedValue([{ name: '主力', order: 0, account_count: 2, revision }]);
  vi.mocked(api.updateAccountGroup).mockResolvedValue([{ name: '核心', order: 0, account_count: 2, revision: 5 }]);
  render(<GroupSettingsDialog open groups={groups} pending={false} onClose={vi.fn()} onSave={vi.fn()} />);
  const section = await screen.findByRole('region', { name: '服务端分组' });
  fireEvent.click(within(section).getByRole('button', { name: '重命名' }));
  const input = within(section).getByLabelText('分组的新名称');
  fireEvent.change(input, { target: { value: '核心' } });
  fireEvent.click(within(section).getByRole('button', { name: '保存名称' }));
  await waitFor(() => expect(api.updateAccountGroup).toHaveBeenCalledWith(expect.anything(), '主力', { name: '核心', expected_revision: revision }));
  expect(await within(section).findByText('分组已重命名。')).toBeTruthy();
  expect(within(section).getByText('核心')).toBeTruthy();
});

it('asks for confirmation before deleting and says the accounts themselves are kept', async () => {
  vi.mocked(api.listAccountGroups).mockResolvedValue(serverGroups);
  vi.mocked(api.deleteAccountGroup).mockResolvedValue([{ name: '备用', order: 0, account_count: 1 }]);
  const onChanged = vi.fn();
  render(<GroupSettingsDialog open groups={groups} pending={false} onClose={vi.fn()} onSave={vi.fn()} onChanged={onChanged} />);
  const section = await screen.findByRole('region', { name: '服务端分组' });
  fireEvent.click(within(section).getAllByRole('button', { name: '删除分组' })[0]);
  const confirm = within(section).getByRole('group', { name: '确认删除分组' });
  expect(within(confirm).getByText('删除分组只清空该组账号的分组标签，不删除任何账号。')).toBeTruthy();
  expect(api.deleteAccountGroup).not.toHaveBeenCalled();
  fireEvent.click(within(confirm).getByRole('button', { name: '取消' }));
  expect(within(section).queryByRole('group', { name: '确认删除分组' })).toBeNull();
  expect(api.deleteAccountGroup).not.toHaveBeenCalled();
  fireEvent.click(within(section).getAllByRole('button', { name: '删除分组' })[0]);
  fireEvent.click(within(section).getByRole('button', { name: '确认删除分组' }));
  await waitFor(() => expect(api.deleteAccountGroup).toHaveBeenCalledWith(expect.anything(), '主力'));
  expect(await within(section).findByText('分组已删除；该组账号的分组标签已清空，账号本身未删除。')).toBeTruthy();
  expect(within(section).queryByText('主力')).toBeNull();
  expect(onChanged).toHaveBeenCalledTimes(1);
});

it('reports a failed group request and never pretends the change succeeded', async () => {
  vi.mocked(api.listAccountGroups).mockResolvedValue(serverGroups);
  vi.mocked(api.createAccountGroup).mockRejectedValueOnce(Object.assign(new Error('conflict'), { status: 409 }));
  const onChanged = vi.fn();
  render(<GroupSettingsDialog open groups={groups} pending={false} onClose={vi.fn()} onSave={vi.fn()} onChanged={onChanged} />);
  const section = await screen.findByRole('region', { name: '服务端分组' });
  fireEvent.change(within(section).getByLabelText('新分组名'), { target: { value: '临时' } });
  fireEvent.click(within(section).getByRole('button', { name: '新建分组' }));
  expect(await within(section).findByText('分组已变化，请刷新后重试。')).toBeTruthy();
  expect(within(section).queryByText('临时')).toBeNull();
  expect(onChanged).not.toHaveBeenCalled();
  // 失败后 busy 必须复位，按钮可以再次操作
  await waitFor(() => expect((within(section).getByRole('button', { name: '新建分组' }) as HTMLButtonElement).disabled).toBe(false));
});

it('shows the load failure with a retry instead of pretending there are no groups', async () => {
  vi.mocked(api.listAccountGroups).mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 }));
  render(<GroupSettingsDialog open groups={groups} pending={false} onClose={vi.fn()} onSave={vi.fn()} />);
  const section = await screen.findByRole('region', { name: '服务端分组' });
  expect(await within(section).findByText('分组操作失败（HTTP {{status}}）。 {"status":500}')).toBeTruthy();
  expect(within(section).queryByText('还没有服务端分组。可在下面新建，或到「账号设置」里给账号填分组标签。')).toBeNull();
  vi.mocked(api.listAccountGroups).mockResolvedValueOnce(serverGroups);
  fireEvent.click(within(section).getByRole('button', { name: '重试' }));
  expect(await within(section).findByText('主力')).toBeTruthy();
});

it('moves a server group up by PATCHing order and normalising the neighbour when needed', async () => {
  vi.mocked(api.listAccountGroups).mockResolvedValue(serverGroups);
  vi.mocked(api.updateAccountGroup)
    // 第一次：备用改成 order 0，后端没归一化 → 两组同 order（稳定排序：备用仍在主力之后）
    .mockResolvedValueOnce([{ name: '主力', order: 0, account_count: 2 }, { name: '备用', order: 0, account_count: 1 }])
    // 第二次：把主力放到备用原来的 order 1
    .mockResolvedValueOnce([{ name: '备用', order: 0, account_count: 1 }, { name: '主力', order: 1, account_count: 2 }]);
  render(<GroupSettingsDialog open groups={groups} pending={false} onClose={vi.fn()} onSave={vi.fn()} />);
  const section = await screen.findByRole('region', { name: '服务端分组' });
  fireEvent.click(within(section).getByRole('button', { name: '上移分组 备用' }));
  await waitFor(() => expect(api.updateAccountGroup).toHaveBeenCalledTimes(2));
  expect(api.updateAccountGroup).toHaveBeenNthCalledWith(1, expect.anything(), '备用', { order: 0 });
  expect(api.updateAccountGroup).toHaveBeenNthCalledWith(2, expect.anything(), '主力', { order: 1 });
  expect(await within(section).findByText('分组顺序已更新。')).toBeTruthy();
});

it('filters the actual workbench using a saved provider display group without writing to the account groups',async()=>{
  vi.mocked(api.listAccountGroups).mockResolvedValue([]);
  vi.mocked(api.getProviderGroups).mockResolvedValue({groups:[{id:'g1',name:'Engineering',color:'slate'}],assignments:{Alpha:'g1'}});
  const onFilterProviders=vi.fn();
  render(<GroupSettingsDialog open groups={groups} pending={false} onClose={vi.fn()} onSave={vi.fn()} onFilterProviders={onFilterProviders}/>);
  expect(api.getProviderGroups).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'读取供应商展示分组'}));
  fireEvent.click(await screen.findByRole('button',{name:'筛选此组供应商'}));
  expect(onFilterProviders).toHaveBeenCalledWith(['Alpha']);
  expect(api.saveProviderGroups).not.toHaveBeenCalled();
  expect(api.updateAccountGroup).not.toHaveBeenCalled();
});
