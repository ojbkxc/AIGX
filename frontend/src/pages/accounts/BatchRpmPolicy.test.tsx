import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import BatchActionsDialog from './BatchActionsDialog';
import BatchRpmPolicy from './BatchRpmPolicy';
import { accountRpmPolicy } from './api';
import { PLUGIN_ACCOUNTS } from '../../lib/storage-keys';
import type { Account } from './types';

vi.mock('./api', () => ({ accountRpmPolicy: vi.fn(), failureStatus: (e: { status?: number }) => e.status }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(() => { cleanup(); localStorage.removeItem(PLUGIN_ACCOUNTS.MASK_LIST_NAMES); vi.resetAllMocks(); });
const uuid = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0');
const account = (n: number, changes: Partial<Account> = {}): Account => ({
  id: uuid(n), tenant_id: 'test', provider: 'Example', label: 'Row ' + n, generation: 3, revision: n,
  pre_enroll_account_id: uuid(100+n), source_lock: { id: uuid(200+n) }, status: 'active', ...changes,
} as Account);
const policy = (max_rpm: number, policy_revision = 1, storage_supports_enable = true) =>
  ({ max_rpm, policy_revision, storage_supports_enable });
const button = (s: string | RegExp) => screen.getByRole('button', { name: s });
const enter = (value: string) => fireEvent.change(screen.getByRole('spinbutton'), { target: { value } });
const preview = () => fireEvent.click(button('预览 RPM 变更'));
const confirm = () => fireEvent.click(button(/确认 RPM 变更/));
it('previews only visible checked linked rows; filtered, revoked, unsupported and unchanged accounts get no writes', async () => {
  const accounts = [account(1), account(2), account(3), account(4, { status: 'revoked' }), account(5), account(6, { label: 'Hidden' })];
  const req = vi.mocked(accountRpmPolicy);
  req.mockResolvedValueOnce(policy(0, 8)).mockResolvedValueOnce(policy(20)).mockResolvedValueOnce(policy(0, 2, false))
    .mockResolvedValueOnce(policy(20, 9));
  const onRun = vi.fn();
  render(<BatchActionsDialog accounts={accounts} selected={new Set(accounts.filter(a => a.id !== uuid(5)).map(a => a.id))}
    busy={false} onClose={vi.fn()} onRun={onRun} />);
  fireEvent.click(button('请求速率'));
  fireEvent.change(screen.getByRole('textbox', { name: '搜索账号' }), { target: { value: 'Row' } });
  enter('20'); expect(req).not.toHaveBeenCalled(); preview();
  await screen.findByRole('button', { name: '确认 RPM 变更 (1)' });
  expect(req.mock.calls.map(c=>c.slice(1))).toEqual([[uuid(1)], [uuid(2)], [uuid(3)]]);
  confirm();
  await screen.findByText(/服务端已确认 RPM 策略。/);
  expect(req.mock.calls[3].slice(1)).toEqual([uuid(1), { expected_account_revision: 1, expected_policy_revision: 8, max_rpm: 20 }]);
  expect(onRun).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: /确认 RPM 变更/ })).toBeNull();
});
it.each([[409, '账号或策略已变化，未保存'],[500, '提交未确认。请重新读取，不会自动重试。']])('stops on %s without retry or claiming unsent writes', async (status, message) => {
  const req = vi.mocked(accountRpmPolicy);
  req.mockResolvedValueOnce(policy(10)).mockResolvedValueOnce(policy(11)).mockResolvedValueOnce(policy(12))
    .mockResolvedValueOnce(policy(0,2)).mockRejectedValueOnce({ status });
  render(<BatchRpmPolicy accounts={[account(1),account(2),account(3)]} disabled={false} onBusy={vi.fn()}/>);
  enter('0'); preview(); await screen.findByRole('button',{ name: /确认 RPM 变更/ }); confirm();
  await waitFor(()=>expect(screen.getAllByRole('listitem')[1].textContent).toContain(message));
  const rows=screen.getAllByRole('listitem');
  expect(rows[0].textContent).toContain('服务端已确认 RPM 策略。'); expect(rows[2].textContent).toContain('未提交');
  expect(req.mock.calls.map(c=>c[1])).toEqual([uuid(1), uuid(2), uuid(3), uuid(1), uuid(2)]);
  expect(screen.queryByRole('button',{name:/确认 RPM 变更/})).toBeNull();
});
it('drops changed account revisions, disables cross-tenant scope and refuses an invalid or excessive selection', async () => {
  const req=vi.mocked(accountRpmPolicy); req.mockResolvedValue(policy(80));
  const busy=vi.fn(), props={disabled:false,onBusy:busy};
  const {rerender}=render(<BatchRpmPolicy accounts={[account(1)]} {...props}/>);
  enter('601'); expect((button('预览 RPM 变更') as HTMLButtonElement).disabled).toBe(true);
  enter('99'); preview(); await screen.findByRole('button',{ name:/确认 RPM 变更/ });
  rerender(<BatchRpmPolicy accounts={[account(1,{revision:10})]} {...props}/>);
  expect(screen.queryByRole('button',{name:/确认 RPM 变更/})).toBeNull();
  rerender(<BatchRpmPolicy accounts={[account(1),account(2,{tenant_id:'other'})]} {...props}/>);
  enter('0'); expect((button('预览 RPM 变更') as HTMLButtonElement).disabled).toBe(true);
  rerender(<BatchRpmPolicy accounts={Array.from({length:33},(_,i)=>account(i+1))} {...props}/>);
  enter('1'); expect((button('预览 RPM 变更') as HTMLButtonElement).disabled).toBe(true);
  expect(req).toHaveBeenCalledTimes(1);
});
it('stops dispatch on unmount even if an in-flight write later resolves',async()=>{
  const req=vi.mocked(accountRpmPolicy);
  let finish!: (value: ReturnType<typeof policy>) => void;
  req.mockResolvedValueOnce(policy(0)).mockResolvedValueOnce(policy(0))
    .mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  const view=render(<BatchRpmPolicy accounts={[account(1),account(2)]} disabled={false} onBusy={vi.fn()}/>);
  enter('50'); preview(); await screen.findByRole('button',{ name:/确认 RPM 变更/ }); confirm();
  expect(within(screen.getByRole('region')).getByRole('spinbutton')).toHaveProperty('disabled',true);
  view.unmount(); expect(req.mock.calls[2][0].aborted).toBe(true);
  await act(async()=>finish(policy(50,2)));
  expect(req).toHaveBeenCalledTimes(3);
});
it('honors stop without cancelling an in-flight write, and labels remaining rows as unsent', async () => {
  const req = vi.mocked(accountRpmPolicy);
  let finish!: (result: ReturnType<typeof policy>) => void;
  req.mockResolvedValueOnce(policy(10)).mockResolvedValueOnce(policy(20))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  render(<BatchRpmPolicy accounts={[account(1), account(2)]} disabled={false} onBusy={vi.fn()} />);
  enter('40'); preview(); await screen.findByRole('button', {name: /确认 RPM 变更/}); confirm();
  fireEvent.click(button(/停止后续操作/));
  expect(req.mock.calls[2][0].aborted).toBe(false);
  await act(async () => finish(policy(40,2)));
  expect(screen.getAllByRole('listitem')[0].textContent).toContain('服务端已确认 RPM 策略。');
  expect(screen.getAllByRole('listitem')[1].textContent).toContain('未提交');
  expect(req.mock.calls.map(c => c[1])).toEqual([uuid(1), uuid(2), uuid(1)]);
});

it('finds a real profile beneath a duplicate remark and submits only its exact account', () => {
  const first = account(1, { label: 'Duplicate', display_profile: { email: 'first@example.com' } });
  const second = account(2, { label: 'Duplicate', display_profile: { email: 'second@example.com' } });
  const onRun = vi.fn();
  render(<BatchActionsDialog accounts={[first, second]} selected={new Set([first.id, second.id])}
    busy={false} onClose={vi.fn()} onRun={onRun} />);
  fireEvent.click(button('展开名单'));
  fireEvent.change(screen.getByRole('textbox', { name: '搜索账号' }), { target: { value: 'SECOND@' } });
  expect(screen.queryByText(first.id)).toBeNull();
  expect(screen.getByText(second.id)).toBeTruthy();
  expect(screen.getByText('second@example.com')).toBeTruthy();
  fireEvent.click(button('确认并执行'));
  expect(onRun).toHaveBeenCalledWith('enable', [second]);
});

it('masks account identity in target list, search and RPM preview while preserving the exact target', async () => {
  localStorage.setItem(PLUGIN_ACCOUNTS.MASK_LIST_NAMES, '1');
  const first = account(1, { label: '', display_profile: { email: 'first@example.com' } });
  const second = account(2, { label: '', display_profile: { email: 'second@example.com' } });
  const request = vi.mocked(accountRpmPolicy);
  request.mockResolvedValueOnce(policy(10));
  render(<BatchActionsDialog accounts={[first, second]} selected={new Set([first.id, second.id])}
    busy={false} onClose={vi.fn()} onRun={vi.fn()} />);
  fireEvent.click(button('展开名单'));
  const search = screen.getByRole('textbox', { name: '搜索账号' });
  fireEvent.change(search, { target: { value: 'second@example.com' } });
  expect(screen.getByText('没有匹配的账号')).toBeTruthy();
  fireEvent.change(search, { target: { value: '#2' } });
  expect(screen.getByText('•••• · #2')).toBeTruthy();
  expect(screen.queryByText(second.id)).toBeNull();
  fireEvent.click(button('请求速率'));
  enter('20'); preview();
  await screen.findByRole('button', { name: '确认 RPM 变更 (1)' });
  expect(screen.getAllByText('•••• · #2')).toHaveLength(2);
  expect(screen.queryByText('second@example.com')).toBeNull();
  expect(request.mock.calls.map(call => call[1])).toEqual([second.id]);
});
