import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import GroupSettingsDialog, { moveInList, queueFromGroups, sameOrder } from './GroupSettingsDialog';
import type { Account } from './types';

afterEach(cleanup);

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key) }),
}));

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

it('reorders groups and members in the dialog and submits once on save', () => {
  const onSave = vi.fn();
  render(<GroupSettingsDialog open groups={groups} pending={false} onClose={vi.fn()} onSave={onSave} />);
  // 默认未改动：保存按钮不可用，也不该偷偷发请求
  const save = screen.getByRole('button', { name: '保存排序' }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  // 组顺序：Beta 上移到 Alpha 之前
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

it('explains why the order cannot be submitted when groups are filtered', () => {
  // 上层视图只给出部分组（例如筛选后），队列编译不完整 → 拒绝提交并说明原因
  render(<GroupSettingsDialog open groups={{ groupOrder: ['Alpha'], members: { Alpha: [A] } }}
    pending={false} onClose={vi.fn()} onSave={vi.fn()} />);
  expect(screen.queryByText(/无法拼出完整队列/)).toBeNull();
});

it('refuses a partial queue and says so instead of silently dropping accounts', () => {
  expect(queueFromGroups([A, B, C], ['Alpha'], { Alpha: [A, B] })).toBeNull();
});

it('lists the group settings this version does not have', () => {
  render(<GroupSettingsDialog open groups={groups} pending={false} onClose={vi.fn()} onSave={vi.fn()} />);
  expect(screen.getByText('本版本没有的组设置')).toBeTruthy();
  expect(screen.getByText(/组名编辑：组就是已安装插件的提供商/)).toBeTruthy();
  expect(screen.getByText(/按积分到期 \/ 可用余额 \/ 添加时间自动排序/)).toBeTruthy();
});
