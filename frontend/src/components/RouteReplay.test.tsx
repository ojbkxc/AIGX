import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from 'i18next';
import type { RouteReplayAttemptItem, RouteReplaySnapshot } from '../types/routing-replay';
import { RouteReplayView } from './RouteReplay';

const apiMock = vi.hoisted(() => ({
  getRouteReplay: vi.fn(),
  getRoutingWorkspace: vi.fn(),
}));
vi.mock('../api', () => ({ api: apiMock }));

const testI18n = i18n.createInstance();
void testI18n.init({
  lng: 'zh',
  resources: { zh: { translation: {} } },
  interpolation: { escapeValue: false },
});

const attempt = (fields: Partial<RouteReplayAttemptItem>): RouteReplayAttemptItem => ({
  index: 1,
  channel_id: 'c1',
  channel_name: '通道一',
  provider: 'openai',
  account: '',
  model: 'example',
  stickyHit: false,
  startedAt: 101,
  finishedAt: 102,
  status: 200,
  error: null,
  notice: null,
  ...fields,
});

function open(snapshot: RouteReplaySnapshot, onOpenAliasConfig?: (alias: string) => void) {
  apiMock.getRouteReplay.mockResolvedValue({ success: true, data: snapshot });
  return render(
    <I18nextProvider i18n={testI18n}>
      <RouteReplayView requestId="req-1" onOpenAliasConfig={onOpenAliasConfig} />
    </I18nextProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('历史请求摘要', () => {
  it('用实际尝试和最终状态展示失败后成功，只读取历史快照', async () => {
    open({
      status_code: 200,
      selected_channel: 'c2',
      attempts: 2,
      attempt_details: [
        attempt({ index: 2, channel_id: 'c2', channel_name: '通道二', startedAt: 105, finishedAt: 108 }),
        attempt({ index: 1, status: 429 }),
      ],
    });
    const summary = within(await screen.findByRole('region', { name: '历史请求摘要' }));
    expect(summary.getByText('第 1 次：通道一 失败（HTTP 429）')).toBeTruthy();
    expect(summary.getByText('最终渠道：通道二')).toBeTruthy();
    expect(summary.getByText('请求结果：成功')).toBeTruthy();
    const disclosure = screen.getByText('查看已保存的路由明细');
    expect(disclosure.parentElement?.hasAttribute('open')).toBe(false);
    fireEvent.click(disclosure);
    expect(disclosure.parentElement?.hasAttribute('open')).toBe(true);
    expect(screen.getByText(/最后一条已记录尝试耗时 3.0s/)).toBeTruthy();
    expect(screen.queryByText(/总耗时/)).toBeNull();
    expect(apiMock.getRouteReplay).toHaveBeenCalledWith('req-1');
    expect(apiMock.getRoutingWorkspace).not.toHaveBeenCalled();
  });

  it('后端未保存结果时不标成功，也不会把候选当成实际尝试或承载', async () => {
    open({ candidate_channels: ['candidate-only'], attempts: 2 });
    const summary = within(await screen.findByRole('region', { name: '历史请求摘要' }));
    expect(summary.getByText('请求结果：未判定')).toBeTruthy();
    expect(summary.getByText('最终渠道：未记录')).toBeTruthy();
    expect(summary.getByText(/部分或全部尝试明细未记录/)).toBeTruthy();
    expect(summary.queryByText(/candidate-only/)).toBeNull();
    fireEvent.click(screen.getByText('查看已保存的路由明细'));
    expect(screen.getByRole('table', { name: '选路情况' }).textContent).toContain('未记录尝试');
    expect(screen.queryByText('成功')).toBeNull();
  });

  it('保留网关拒绝的零次上游尝试，以及当时不同的渠道过滤原因', async () => {
    open({
      status_code: 503,
      attempts: 0,
      filtered_channels: [
        { channel_id: 'timer', reason: 'cooldown' },
        { channel_id: 'probe', reason: 'cooldown_probe_in_flight' },
      ],
    });
    const summary = within(await screen.findByRole('region', { name: '历史请求摘要' }));
    expect(summary.getByText('尝试次数: 0 次')).toBeTruthy();
    expect(summary.queryByText(/部分或全部尝试明细未记录/)).toBeNull();
    fireEvent.click(screen.getByText('查看已保存的路由明细'));
    const table = within(screen.getByRole('table', { name: '选路情况' }));
    expect(table.getByText('timer').closest('[role=row]')?.textContent).toContain('cooldown');
    expect(table.getByText('probe').closest('[role=row]')?.textContent).toContain('cooldown_probe_in_flight');
    expect(apiMock.getRoutingWorkspace).not.toHaveBeenCalled();
  });

  it('不会将只有同名显示名的尝试归到候选渠道 ID 上', async () => {
    open({
      candidate_channels: ['candidate-42', 'actual-id'],
      attempt_details: [
        attempt({ index: 1, channel_id: '', channel_name: 'candidate-42', status: 503, error: 'other failure' }),
        attempt({ index: 2, channel_id: 'actual-id', channel_name: 'candidate-42', status: 429 }),
      ],
    });
    fireEvent.click(await screen.findByText('查看已保存的路由明细'));
    const table = within(screen.getByRole('table', { name: '选路情况' }));
    const unmatched = table.getByText('candidate-42').closest('[role=row]')!;
    expect(unmatched.textContent).toContain('未记录尝试');
    expect(unmatched.textContent).not.toContain('other failure');
    expect(table.getByText('actual-id').closest('[role=row]')?.textContent).toContain('尝试失败');
  });

  it('只显示已保存的失败轮次；部分截断且无状态码时不补猜 HTTP 状态', async () => {
    open({
      status_code: 503,
      selected_channel: 'c1',
      attempts: 8,
      attempt_details: [attempt({ index: 3, status: null, error: '断开连接' })],
      attempt_details_truncated: 7,
    });
    const summary = within(await screen.findByRole('region', { name: '历史请求摘要' }));
    expect(summary.getByText('第 3 次：通道一 失败')).toBeTruthy();
    expect(summary.getByText('请求结果：失败')).toBeTruthy();
    expect(summary.getByText('最终渠道：未记录')).toBeTruthy();
    expect(summary.queryByText('最终渠道：通道一')).toBeNull();
    expect(summary.getByText(/部分或全部尝试明细未记录/)).toBeTruthy();
    expect(summary.queryByText(/HTTP/)).toBeNull();
  });

  it('展开历史细节也不读取现行配置，只有明确点击比较才读取', async () => {
    apiMock.getRoutingWorkspace.mockResolvedValue({ success: true, data: {} });
    open({
      model: 'example',
      candidate_channels: ['candidate'],
      filtered_channels: [{ channel_id: 'skipped', reason: 'blocked' }],
    });
    const disclosure = await screen.findByText('查看已保存的路由明细');
    fireEvent.click(disclosure);
    expect(screen.getByText('已保存 1 个候选 · 1 个已过滤渠道')).toBeTruthy();
    expect(apiMock.getRoutingWorkspace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '对比当前配置' }));
    expect(await screen.findByRole('dialog', { name: '当时配置与当前配置' })).toBeTruthy();
    expect(apiMock.getRoutingWorkspace).toHaveBeenCalledTimes(1);
  });

  it('找不到请求时显示历史查询空态，不会用当前配置补全', async () => {
    apiMock.getRouteReplay.mockRejectedValue(Object.assign(new Error('Log not found'), { status: 404 }));
    render(<I18nextProvider i18n={testI18n}><RouteReplayView requestId="missing" /></I18nextProvider>);
    expect(await screen.findByText(/未找到此请求的历史记录/)).toBeTruthy();
    expect(screen.queryByText('查看已保存的路由明细')).toBeNull();
    expect(apiMock.getRoutingWorkspace).not.toHaveBeenCalled();
  });
});

it('links routing configuration to the original client alias, not the rewritten model', async () => {
  const openAlias = vi.fn();
  open({ origin_model: 'public-alias', model: 'upstream/model-a', status_code: 200, candidate_channels: ['recorded-candidate'] }, openAlias);
  fireEvent.click(await screen.findByRole('button', { name: '查看此别名的当前路由' }));
  expect(openAlias).toHaveBeenCalledTimes(1);
  expect(openAlias).toHaveBeenCalledWith('public-alias');
  expect(apiMock.getRoutingWorkspace).not.toHaveBeenCalled();
});

it('对比弹窗支持 Escape 关闭并对齐粘性标签（会话内 / 每轮）', async () => {
  apiMock.getRoutingWorkspace.mockResolvedValue({
    success: true,
    data: { settings: { strategy: 'weighted', sticky: 'session' }, customized: false, model: 'example' },
  });
  open({
    model: 'example',
    candidate_channels: ['candidate'],
    route_config: { strategy: 'weighted', sticky_enabled: true },
  });
  fireEvent.click(await screen.findByText('查看已保存的路由明细'));
  const trigger = screen.getByRole('button', { name: '对比当前配置' });
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: '当时配置与当前配置' });
  expect(await within(dialog).findByText('会话内')).toBeTruthy();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: '当时配置与当前配置' })).toBeNull();
  expect(document.activeElement).toBe(trigger);
});
