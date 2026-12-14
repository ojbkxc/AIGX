/**
 * 「运行信息」侧栏（`agent-ops-panel.tsx`）回归。
 *
 * 钉四件事——都是**行为面**，不看内部实现：
 *   1. 各来源独立：`/api/purge` 挂了只是「网关状态」空态，渠道与最近请求照常渲染
 *      （此前没有这块面板，是因为页面右栏被 A2A 客户端检测占着；换成运维面之后，
 *      最容易被写成「一个 catch 全清空」的形态，这条防的就是那个回归）。
 *   2. 最近错误从**同一批**最近请求里筛：非 2xx 或带 error_msg 才算，2xx 干净行不许误报。
 *   3. 所有来源全挂 → 显式「加载失败 + 重试」，而不是静默空态（静默空态会被读成「一切正常」）。
 *   4. 缺字段按「未知」渲染：`inflight` 不下发时显示 `—`，**不能**补 0 冒充「当前无在途」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// i18n：把 key 原样返回，断言的是 key（与 tool-call-card.test.tsx 同口径）
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const getPurge = vi.fn();
const listChannels = vi.fn();
const listRequestLogs = vi.fn();
const getRealtime = vi.fn();
const request = vi.fn();

vi.mock('../api/client', () => ({
  API_BASE: '/api',
  request: (...a: unknown[]) => request(...a),
}));

vi.mock('../api', () => ({
  api: {
    getPurge: (...a: unknown[]) => getPurge(...a),
    listChannels: (...a: unknown[]) => listChannels(...a),
    listRequestLogs: (...a: unknown[]) => listRequestLogs(...a),
    getRealtime: (...a: unknown[]) => getRealtime(...a),
  },
}));

import AgentOpsPanel, { fmtStamp, humanUptime, toRecentRows } from './agent-ops-panel';

const ok = <T,>(data: T) => Promise.resolve({ success: true, data });

function purgeData(patch: Record<string, unknown> = {}) {
  return {
    runtime: { pid: 1, uptime_secs: 90_061, upstream: '本地上游', inflight: 3, ...patch },
    stats_24h: { responses: 42 },
  };
}

function logRow(patch: Record<string, unknown> = {}) {
  return {
    id: 'log-1',
    created_at: 1_700_000_000,
    model: 'gpt-4o',
    status_code: 200,
    latency_ms: 120,
    error_msg: null,
    ...patch,
  };
}

beforeEach(() => {
  request.mockResolvedValue({ success: true, data: { total: 0, needs_human: 0, human_requested: 0, awaiting_user_confirmation: 0 } });
  getRealtime.mockResolvedValue({ success: true, data: { window_secs: 300, total_requests: 0, errors: 0 } });
});

afterEach(() => {
  cleanup();
  getPurge.mockReset();
  listChannels.mockReset();
  listRequestLogs.mockReset();
  getRealtime.mockReset();
  request.mockReset();
});

describe('运行信息侧栏 — 各来源独立', () => {
  it('网关状态取数失败时，供应商与最近请求照常渲染（不整栏清空）', async () => {
    getPurge.mockReturnValue(Promise.reject(new Error('boom')));
    listChannels.mockReturnValue(ok([{ status: 'enabled' }, { status: 'disabled' }, { status: 'enabled' }]));
    listRequestLogs.mockReturnValue(ok([logRow()]));

    render(<AgentOpsPanel />);

    // 供应商：3 家里 2 家启用
    await waitFor(() => expect(screen.getByText('2')).toBeTruthy());
    // 最近请求那一行在
    expect(screen.getByText('gpt-4o')).toBeTruthy();
    // 只标记故障来源，不把整个网关说成不可用。
    expect(screen.getAllByText('此区块加载失败')).toHaveLength(1);
    expect(screen.queryByText('加载失败')).toBeNull();
  });

  it('所有来源失败 → 显式「加载失败」+ 重试（不是静默空态）', async () => {
    getPurge.mockReturnValue(Promise.reject(new Error('a')));
    listChannels.mockReturnValue(Promise.reject(new Error('b')));
    listRequestLogs.mockReturnValue(Promise.reject(new Error('c')));
    getRealtime.mockRejectedValue(new Error('d'));

    render(<AgentOpsPanel />);

    await waitFor(() => expect(screen.getByText('加载失败')).toBeTruthy());
    expect(screen.getByText('重试')).toBeTruthy();
  });
});

describe('运行信息侧栏 — 最近错误从同一批里筛', () => {
  it('2xx 干净行不误报；非 2xx 与带 error_msg 的才进「最近错误」', async () => {
    getPurge.mockReturnValue(ok(purgeData()));
    listChannels.mockReturnValue(ok([{ status: 'enabled' }]));
    listRequestLogs.mockReturnValue(ok([
      logRow({ id: 'a', request_id: 'req+one & two', status_code: 500, error_msg: '上游 500' }),
      logRow({ id: 'b', status_code: 200, error_msg: null }),
      logRow({ id: 'c', status_code: 200, error_msg: '上游拒答' }),
    ]));

    render(<AgentOpsPanel />);

    const replay = await screen.findByRole('link', { name: '查看此请求回放' });
    expect(replay.getAttribute('href')).toBe('/routing?request=req%2Bone+%26+two');
    expect(replay.getAttribute('target')).toBe('_blank');
    expect(screen.getByText('请在请求日志查看错误详情')).toBeTruthy();
    expect(screen.queryByText('上游 500')).toBeNull();
    expect(screen.queryByText('上游拒答')).toBeNull();
    const health = screen.getByRole('link', { name: '查看渠道健康' });
    expect(health.getAttribute('href')).toBe('/channels?tab=health');
    // 干净那条的正文不会出现在错误区（正文也不进列表，只显示模型+状态码+耗时）
    expect(screen.queryByText('这批最近请求未发现错误')).toBeNull();
  });

  it('没有错误时，仅描述本次日志样本，不表示整个网关正常', async () => {
    getPurge.mockReturnValue(ok(purgeData()));
    listChannels.mockReturnValue(ok([{ status: 'enabled' }]));
    listRequestLogs.mockReturnValue(ok([logRow()]));

    render(<AgentOpsPanel />);

    await waitFor(() => expect(screen.getByText('这批最近请求未发现错误')).toBeTruthy());
  });
});

describe('运行信息侧栏 — 缺字段按未知渲染', () => {
  it('后端不下发 inflight 时显示「—」，不补 0', async () => {
    getPurge.mockReturnValue(ok(purgeData({ inflight: undefined })));
    listChannels.mockReturnValue(ok([]));
    listRequestLogs.mockReturnValue(ok([]));

    render(<AgentOpsPanel />);

    await waitFor(() => expect(screen.getByText('在途请求')).toBeTruthy());
    // 关键：不许补 0 冒充「当前无在途」——那会被读成真实测得的 0
    const inflightRow = screen.getByText('在途请求').parentElement;
    expect(inflightRow?.querySelector('dd')?.textContent).toBe('—');
  });

  it('刷新按钮会重新取数一次（不是只渲染时取一次）', async () => {
    getPurge.mockReturnValue(ok(purgeData()));
    listChannels.mockReturnValue(ok([{ status: 'enabled' }]));
    listRequestLogs.mockReturnValue(ok([logRow()]));

    render(<AgentOpsPanel />);
    await screen.findByText('在途请求');
    await screen.findByText('3');
    expect(getPurge).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '刷新' }));

    await waitFor(() => expect(getPurge).toHaveBeenCalledTimes(2));
  });
});

describe('运行信息侧栏 — 刷新降级', () => {
  it('关闭运行面板时取消正在读取的请求', async () => {
    let observedSignal: AbortSignal | undefined;
    getPurge.mockImplementation((_params: unknown, signal: AbortSignal) => {
      observedSignal = signal;
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    });
    listChannels.mockReturnValue(ok([]));
    listRequestLogs.mockReturnValue(ok([]));
    const result = render(<AgentOpsPanel />);

    await waitFor(() => expect(observedSignal?.aborted).toBe(false));
    result.unmount();
    expect(observedSignal?.aborted).toBe(true);
  });


  it('刷新失败保留上一份数据，同时不再报告日志样本正常', async () => {
    getPurge.mockReturnValueOnce(ok(purgeData())).mockResolvedValue({ success: false, data: {} });
    listChannels.mockReturnValue(ok([{ status: 'enabled' }]));
    listRequestLogs.mockReturnValueOnce(ok([logRow()])).mockRejectedValue(new Error('offline'));

    render(<AgentOpsPanel />);
    await screen.findByText('这批最近请求未发现错误');
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));

    await screen.findByText('最近错误状态未能更新');
    expect(screen.getAllByText('刷新失败，显示上次数据')).toHaveLength(2);
    expect(screen.getAllByText(/数据读取时间/).filter((stamp) => stamp.closest('.agent-ops-source-status'))).toHaveLength(2);
    expect(screen.getByText('gpt-4o')).toBeTruthy();
    expect(screen.getByText('本地上游')).toBeTruthy();
    expect(screen.queryByText('这批最近请求未发现错误')).toBeNull();
  });

  it('有效空列表说明没有历史请求，不等于服务健康', async () => {
    getPurge.mockReturnValue(ok(purgeData({ inflight: null })));
    listChannels.mockReturnValue(ok([]));
    listRequestLogs.mockReturnValue(ok([]));
    render(<AgentOpsPanel />);

    await screen.findByText('暂无请求记录');
    expect(screen.queryByText('这批最近请求未发现错误')).toBeNull();
    expect(screen.getByText('在途请求').parentElement?.querySelector('dd')?.textContent).toBe('—');
  });
});

describe('运行信息侧栏 — 网关请求诊断', () => {
  function stubOtherSources() {
    getPurge.mockReturnValue(ok(purgeData()));
    listChannels.mockReturnValue(ok([]));
    listRequestLogs.mockReturnValue(ok([logRow()]));
  }

  it('用完整窗口的计数计算错误率，不用最近五条样本代替', async () => {
    stubOtherSources();
    getRealtime.mockResolvedValue({
      success: true, data: { window_secs: 300, total_requests: 40, errors: 5, avg_latency_ms: 82 },
    });
    render(<AgentOpsPanel />);
    const region = screen.getByRole('region', { name: '请求诊断' });
    await within(region).findByText('12.5%');
    expect(within(region).getByText('40')).toBeTruthy();
    expect(within(region).getByText('5')).toBeTruthy();
    expect(within(region).getByText('82 ms')).toBeTruthy();
    expect(await screen.findByText('这批最近请求未发现错误')).toBeTruthy();
  });

  it('零流量不算 0% 错误率，坏数据也不伪装成零', async () => {
    stubOtherSources();
    getRealtime.mockResolvedValueOnce({
      success: true, data: { window_secs: 300, total_requests: 0, errors: 0, avg_latency_ms: 0 },
    }).mockResolvedValue({
      success: true, data: { window_secs: 300, total_requests: 1, errors: 2 },
    });
    render(<AgentOpsPanel />);
    const region = screen.getByRole('region', { name: '请求诊断' });
    await within(region).findByText('这个时间窗内没有请求');
    expect(within(region).queryByText('0.0%')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await within(region).findByText('刷新失败，显示上次数据');
    expect(within(region).getByText('这个时间窗内没有请求')).toBeTruthy();
    expect(within(region).queryByText('200.0%')).toBeNull();
  });
});

describe('运行信息侧栏 — 纯函数取值表', () => {
  it('humanUptime：天/小时/分钟/秒四档与未知', () => {
    const t = (k: string) => k;
    expect(humanUptime(null, t)).toBe('—');
    expect(humanUptime(Number.NaN, t)).toBe('—');
    expect(humanUptime(45, t)).toBe('45 秒');
    expect(humanUptime(125, t)).toBe('2 分钟');
    expect(humanUptime(3_661, t)).toBe('1 小时 1 分钟');
    expect(humanUptime(90_061, t)).toBe('1 天 1 小时');
  });

  it('toRecentRows：缺 created_at 的行丢弃（排不出先后就不排），并截到 5 条', () => {
    const rows = toRecentRows(
      Array.from({ length: 8 }, (_v, i) => logRow({ id: `r${i}`, created_at: 1_700_000_000 + i })),
    );
    expect(rows).toHaveLength(5);
    expect(rows[0].id).toBe('r0');

    const withBad = toRecentRows([
      logRow({ id: 'ok' }),
      { id: 'no-ts', model: 'x' },
      { id: 'zero-ts', created_at: 0 },
      null,
      'garbage',
    ]);
    expect(withBad.map((r) => r.id)).toEqual(['ok']);
  });

  it('fmtStamp：unix 秒按本地时区格式化，非法值给占位', () => {
    const d = new Date(1_700_000_000 * 1000);
    const p = (n: number) => String(n).padStart(2, '0');
    expect(fmtStamp(1_700_000_000)).toBe(
      `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`,
    );
    expect(fmtStamp(Number.NaN)).toBe('—');
  });
});

describe('运行信息侧栏 — 客服分流', () => {
  beforeEach(() => {
    getPurge.mockReturnValue(ok(purgeData()));
    listChannels.mockReturnValue(ok([]));
    listRequestLogs.mockReturnValue(ok([]));
  });

  const summary = { total: 12, needs_human: 9, human_requested: 2, awaiting_user_confirmation: 3 };

  it('按实际两类结果展示，人工请求是子集，读取与工单跳转不触发写入', async () => {
    request.mockReturnValue(ok({ ...summary, draft_ready: 99, email: 'not-shown@example.test' }));
    render(<AgentOpsPanel />);
    const panel = within(screen.getByRole('region', { name: '客服分流' }));
    const count = (label: string) => panel.getByText(label).parentElement?.querySelector('dd')?.textContent;
    expect(panel.getByText('正在读取客服分流…')).toBeTruthy();
    await panel.findByText('等待用户确认');
    expect(count('未关闭工单总数')).toBe('12');
    expect(count('需人工处理')).toBe('9');
    expect(count('其中：用户要求人工')).toBe('2');
    expect(count('等待用户确认')).toBe('3');
    expect(panel.queryByText('not-shown@example.test')).toBeNull();
    expect(panel.getByRole('link', { name: '前往工单处理' }).getAttribute('href')).toBe('/tickets');
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('GET', '/api/admin/tickets/triage-summary', null, { signal: expect.any(AbortSignal) });
  });

  it('总数包含旧记录时说明范围，不将旧记录计入等待确认', async () => {
    request.mockReturnValue(ok({ ...summary, total: 13, draft_ready: 1 }));
    render(<AgentOpsPanel />);
    const panel = within(screen.getByRole('region', { name: '客服分流' }));
    await panel.findByText('总数包含尚未形成分流结果的工单。');
    expect(panel.getByText('等待用户确认').parentElement?.querySelector('dd')?.textContent).toBe('3');
  });

  it('缺少准确的确认计数不把旧草稿数当确认数；错误状态可重试', async () => {
    request.mockReturnValueOnce(ok({ total: 12, needs_human: 9, human_requested: 2, draft_ready: 3 }))
      .mockReturnValueOnce(ok(summary)).mockRejectedValue(new Error('do not display raw error'));
    render(<AgentOpsPanel />);
    const panel = within(screen.getByRole('region', { name: '客服分流' }));
    await panel.findByText('未能读取分流数据');
    expect(panel.queryByText('等待用户确认')).toBeNull();
    fireEvent.click(panel.getByRole('button', { name: '重试分流概览' }));
    await panel.findByText('等待用户确认');
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await panel.findByText('分流刷新失败，显示上次数据');
    expect(panel.getByText(/数据读取时间/)).toBeTruthy();
    expect(panel.getByText('3')).toBeTruthy();
    expect(panel.queryByText('do not display raw error')).toBeNull();
  });
});
