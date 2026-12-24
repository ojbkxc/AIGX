import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ParallelRequestsPanel from './ParallelRequestsPanel';

const request = vi.hoisted(() => vi.fn());
vi.mock('../../api/client', () => ({ request }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(() => { cleanup(); request.mockReset(); });

const settings = { enabled: false, concurrency: 3, refillAttempts: 2, refillIntervalSeconds: 1,
  spreadMode: 'queue_order', triggerMode: 'hedged', hedgeDelaySeconds: 4,
  bypassWhenStickyHit: true, enabledTargets: [], overrides: {} };
const view = (revision: string) => ({ success: true, data: { settings, revision, targets: [], executionWired: true } });
const legacyView = (revision: string) => ({ success: true, data: { settings, revision, targets: [] } });

it('keeps dirty edits, blocks stale writes during reload, and warns when execution is unconfirmed', async () => {
  let finish!: (value: ReturnType<typeof view>) => void;
  request.mockResolvedValueOnce(legacyView('R1')).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(Object.assign(new Error('revision conflict'), { status: 409 }));
  render(<ParallelRequestsPanel />);
  // 数据面未回执 executionWired（旧版网关）时才提示「不会改变实际行为」——
  // 正常网关（executionWired: true）不得再显示这句（否则等于谎报功能未接通）。
  expect(await screen.findByText(/保存不会改变实际请求行为/)).toBeTruthy();
  const input = screen.getByRole('spinbutton', { name: '同时发起路数（2–10）' }) as HTMLInputElement;
  const reload = screen.getByRole('button', { name: '重新读取' }) as HTMLButtonElement;
  const save = screen.getByRole('button', { name: '保存并发配置' }) as HTMLButtonElement;
  fireEvent.change(input, { target: { value: '5' } });
  expect(reload.disabled).toBe(true);
  fireEvent.click(reload);
  expect(request).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '撤销修改' }));
  fireEvent.click(reload);
  await waitFor(() => expect(input.matches(':disabled')).toBe(true));
  expect(save.disabled).toBe(true);
  finish(view('R2'));
  await waitFor(() => expect(input.matches(':disabled')).toBe(false));
  fireEvent.change(input, { target: { value: '6' } });
  fireEvent.click(save);
  expect((await screen.findByRole('alert')).textContent).toContain('其他窗口');
  expect(request).toHaveBeenLastCalledWith('PUT', '/api/routing/parallel', {
    settings: { ...settings, concurrency: 6 }, revision: 'R2',
  });
  expect(input.value).toBe('6');
});
it('edits only the selected target, submits the revision, and keeps the draft on conflict', async () => {
  const settings = {enabled: false, concurrency: 3, refillAttempts: 2, refillIntervalSeconds: 1, spreadMode: 'queue_order',
    triggerMode: 'hedged', hedgeDelaySeconds: 4, bypassWhenStickyHit: true, enabledTargets: ['g1','g2'], overrides: {}};
  request.mockResolvedValueOnce({success:true, data:{settings, revision:'R7', executionWired:true, targets:['g1','g2'].map(id => ({
    id, kind:'group', label:id, providerCount:1, accountCount:2,
  }))}}).mockRejectedValueOnce(Object.assign(new Error('revision conflict'), {status:409}));
  render(<ParallelRequestsPanel />);
  const target = within(await screen.findByRole('group', {name:'g1'}));
  // executionWired：true → 不再显示「配置不改变行为」的旧提示
  expect(screen.queryByText(/保存不会改变实际请求行为/)).toBeNull();
  fireEvent.click(target.getByRole('checkbox', {name:'自定义'}));
  const input = target.getByRole('spinbutton', {name:'同时发起路数（2–10）'}) as HTMLInputElement;
  expect(input.value).toBe('3');
  fireEvent.change(input, {target:{value:'5'}});
  expect((screen.getByRole('button', {name:'重新读取'}) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', {name:'保存并发配置'}));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('其他窗口'));
  expect(request).toHaveBeenLastCalledWith('PUT','/api/routing/parallel',{
    settings:{...settings, overrides:{g1:{concurrency:5,refillAttempts:2,triggerMode:'hedged',hedgeDelaySeconds:4}}}, revision:'R7',
  });
  expect(input.value).toBe('5');
  fireEvent.click(target.getByRole('checkbox', {name:'自定义'}));
  expect(target.queryByRole('spinbutton')).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
});

it('clamps out-of-range or cleared numeric inputs and reports dirty state', async () => {
  const onDirtyChange = vi.fn();
  request.mockResolvedValueOnce(view('R1'));
  render(<ParallelRequestsPanel onDirtyChange={onDirtyChange} />);
  const input = (await screen.findByRole('spinbutton', { name: '同时发起路数（2–10）' })) as HTMLInputElement;
  expect(input.value).toBe('3');
  fireEvent.change(input, { target: { value: '' } });
  expect(input.value).toBe('3');
  fireEvent.change(input, { target: { value: '99' } });
  expect(input.value).toBe('10');
  expect(onDirtyChange).toHaveBeenCalledWith(true);
});

it('executionWired=true suppresses the stale "does not change behaviour" notice', async () => {
  request.mockResolvedValueOnce(view('R1'));
  render(<ParallelRequestsPanel />);
  expect(await screen.findByRole('spinbutton', { name: '同时发起路数（2–10）' })).toBeTruthy();
  expect(screen.queryByText(/保存不会改变实际请求行为/)).toBeNull();
});
