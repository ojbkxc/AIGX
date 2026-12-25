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

it('supports search, enabled-only filter, disable-all, reset defaults, and safety boundaries', async () => {
  const populated = {
    enabled: true,
    concurrency: 3,
    refillAttempts: 2,
    refillIntervalSeconds: 1,
    spreadMode: 'queue_order',
    triggerMode: 'immediate',
    hedgeDelaySeconds: 4,
    bypassWhenStickyHit: true,
    enabledTargets: ['model:gpt-4o'],
    overrides: {},
  };
  request.mockResolvedValueOnce({
    success: true,
    data: {
      settings: populated,
      revision: 'R10',
      executionWired: true,
      defaults: { ...populated, enabled: false, enabledTargets: [] },
      targets: [
        {
          id: 'model:gpt-4o',
          kind: 'model',
          label: 'gpt-4o',
          modelId: 'gpt-4o',
          providerCount: 2,
          accountCount: 3,
          candidates: [
            { id: 'c1', name: 'acc-1', providerId: 'openai', providerLabel: 'OpenAI' },
            { id: 'c2', name: 'acc-2', providerId: 'azure', providerLabel: 'Azure' },
            { id: 'c3', name: 'acc-3', providerId: 'openai', providerLabel: 'OpenAI' },
          ],
        },
        {
          id: 'model:solo-model',
          kind: 'model',
          label: 'solo-model',
          modelId: 'solo-model',
          providerCount: 1,
          accountCount: 1,
          candidates: [
            { id: 's1', name: 'solo-acc', providerId: 'only', providerLabel: 'Only' },
          ],
        },
      ],
    },
  });
  render(<ParallelRequestsPanel />);
  expect(await screen.findByText('消耗提醒与安全边界')).toBeTruthy();
  expect(screen.getByText('可能产生多倍请求与额度消耗')).toBeTruthy();
  expect(screen.getByText('不适用任务自动单路执行')).toBeTruthy();
  expect(screen.getByText('先响应先采纳，绝不混拼')).toBeTruthy();
  expect(screen.getByText('主动取消不计入失败保护')).toBeTruthy();

  // Simulator renders 3 scenarios against real candidates
  expect(screen.getByText('过程推演')).toBeTruthy();
  expect(screen.getByText('acc-2')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '遇 429 补位' }));
  expect(screen.getByText('429 限流')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '全员失败' }));
  expect(screen.getByText('503 上游异常')).toBeTruthy();

  // Search and enabled-only filter
  const search = screen.getByPlaceholderText('搜索模型或路由组');
  fireEvent.change(search, { target: { value: 'solo' } });
  expect(screen.queryByRole('group', { name: 'gpt-4o' })).toBeNull();
  expect(screen.getByRole('checkbox', { name: /solo-model/ })).toBeTruthy();
  expect(screen.getByText(/可用渠道/)).toBeTruthy();

  fireEvent.change(search, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '仅看已开' }));
  expect(screen.getByRole('group', { name: 'gpt-4o' })).toBeTruthy();
  expect(screen.queryByRole('checkbox', { name: /solo-model/ })).toBeNull();

  // Disable all shows 0-target warning
  fireEvent.click(screen.getByRole('button', { name: '全部关闭' }));
  expect(screen.getByText(/尚未开启任何模型或路由组/)).toBeTruthy();

  // Reset defaults opens ConfirmDialog and restores defaults on confirm
  fireEvent.click(screen.getByRole('button', { name: '恢复建议值' }));
  fireEvent.click(await screen.findByRole('button', { name: '恢复' }));
  await waitFor(() => expect(screen.queryByText(/尚未开启任何模型或路由组/)).toBeNull());
});
