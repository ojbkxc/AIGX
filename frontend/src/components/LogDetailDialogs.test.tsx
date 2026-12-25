import * as clipboard from '../lib/clipboard';
/**
 * 请求日志详情 —— 「供应商」一行的取值口径。
 *
 * 背景（线上现象）：日志页的「供应商」列此前读的是 `channel_name`（渠道/账号池
 * 的**名字**），而「是哪一家上游扛的」这个维度（后端 `provider`：渠道型=协议族，
 * 账号池型=账号的家 trae / xiaohuanxiong …）从来没落过日志，于是这一列在有渠道
 * 名时显示渠道名、没渠道名时一律「—」，管理员无法据此判断「这次是哪一家」。
 *
 * 本测试钉住三件事：
 * 1. 有 `provider` 时**必须显示它**（不能因为缺 `channel_name` 就显示「—」——
 *    「有数据也显示 —」正是要修的那个 bug 形态）；
 * 2. 有 `provider` 时 `channel_name` 仍作为归属信息保留（两个维度都不丢）；
 * 3. 老日志（无 `provider` 键）逐字回退到改造前的显示（无回归）。
 *
 * 语言：测试环境初始语言取自 navigator（jsdom 是 en-US），故标签一律按
 * 「取到的那一行」断言，不依赖「供应商」这个中文标签的翻译结果。
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { setQuotaPerYuan } from '../lib/quotaRate';
import { RequestLogDetail } from './LogDetailDialogs';
import type { RequestLogItem } from '../pages/Logs';
import { i18nReady } from '../i18n';

beforeAll(() => i18nReady);
afterEach(cleanup);

function baseLog(over: Partial<RequestLogItem>): RequestLogItem {
  return {
    id: 'req-1',
    created_at: 1_700_000_000,
    model: 'gpt-4o',
    status_code: 200,
    latency_ms: 120,
    input_tokens: 10,
    output_tokens: 20,
    cost: 5,
    ...over,
  };
}

function renderDetail(log: RequestLogItem): void {
  render(<RequestLogDetail log={log} admin onClose={vi.fn()} />);
}

/** 取「供应商」那一行的值（按 label 找行，再取同行 value 单元格）。 */
function providerRowValue(): string {
  const label = screen
    .getAllByText(/^(供应商|Provider)$/)
    .find((node) => node.className.includes('log-detail-label'));
  expect(label, '详情里应有「供应商」一行').toBeTruthy();
  const value = label!.parentElement?.querySelector('.log-detail-value');
  return (value?.textContent ?? '').trim();
}

describe('RequestLogDetail 供应商行', () => {
  it('账号池型：显示 provider（家名），渠道名作括号归属', () => {
    renderDetail(
      baseLog({ provider: 'trae', channel_name: 'Trae 账号池', channel_id: 'ch-pool' }),
    );
    const value = providerRowValue();
    expect(value).toContain('trae');
    // 两个维度都在：供应商在前，渠道名/ID 作归属
    expect(value).toContain('Trae 账号池');
    expect(value).toContain('ch-pool');
  });

  it('渠道型：显示协议族（不是渠道名），不因渠道名不同而变形', () => {
    renderDetail(
      baseLog({ provider: 'anthropic', channel_name: '主力 Claude', channel_id: 'ch-9' }),
    );
    const value = providerRowValue();
    expect(value.startsWith('anthropic')).toBe(true);
    expect(value).toContain('主力 Claude');
  });

  it('有 provider 但没有 channel_name：仍显示 provider，绝不显示「—」', () => {
    // 这条正是「有数据也显示 —」的回归判据：渠道名缺失不该把供应商也吞掉
    renderDetail(baseLog({ provider: 'xiaohuanxiong', channel_id: 'ch-x' }));
    const value = providerRowValue();
    expect(value).toContain('xiaohuanxiong');
    expect(value).not.toBe('—');
  });

  it('老日志（无 provider 键）：逐字回退到改造前的 channel_name 显示', () => {
    renderDetail(baseLog({ channel_name: '老渠道', channel_id: 'ch-old' }));
    const value = providerRowValue();
    expect(value).toContain('老渠道');
    expect(value).toContain('ch-old');
  });

  it('三者皆无：显示占位符「—」（真的没记录，不编造）', () => {
    renderDetail(baseLog({}));
    expect(providerRowValue()).toBe('—');
  });
});

describe('RequestLogDetail 请求观测', () => {
  it('选路早退显示零次尝试，不套用旧数据的默认一次', () => {
    renderDetail(baseLog({ attempts: 0, status_code: 503, input_tokens: 0, output_tokens: 0, cost: 0 }));
    const label = screen.getByText(/^(尝试次数|Attempts)$/);
    expect(label.parentElement?.querySelector('.log-detail-value')?.textContent).toMatch(/^0 (次|times)$/);
  });

  it('显示客户端标注的梦境入口及服务端记录的未运行状态', () => {
    renderDetail(baseLog({
      key_id: 'chat_test', chat_surface: 'dreamland', purge_applied: false, purge_evaluated: false,
    }));
    expect(screen.getByText(/心动梦境（客户端标注）|Dreamland \(client-reported\)/)).toBeTruthy();
    expect(screen.getByText(/处理链未运行|Processing chain did not run/)).toBeTruthy();
  });

  it('后端已剥离内部字段时，缓存的管理员标记也不会显示内部字段名', () => {
    renderDetail(baseLog({ key_id: 'chat_test' }));
    expect(screen.queryByText(/^(破甲控制台|Purge Console)$/)).toBeNull();
  });

  it('普通用户的详情不显示观测内部字段（即使客户端拿到了这些字段）', () => {
    render(<MemoryRouter><RequestLogDetail admin={false} log={baseLog({
      key_id: 'chat_test', chat_surface: 'dreamland', purge_applied: true, purge_evaluated: true,
    })} onClose={vi.fn()} /></MemoryRouter>);
    expect(screen.queryByText(/心动梦境（客户端标注）|Dreamland \(client-reported\)/)).toBeNull();
    expect(screen.queryByText(/已标记应用|Application recorded/)).toBeNull();
  });
});

describe('RequestLogDetail exact trace and usage', () => {
  it('uses the actual AIGX request ID for replay instead of guessing from the row ID', () => {
    render(<MemoryRouter><RequestLogDetail log={baseLog({
      id: 'log-row-9', request_id: 'req-actual:5', created_at: 1_700_000_000,
    })} admin onClose={vi.fn()} /></MemoryRouter>);
    expect(screen.getByRole('link', { name: /查看完整路由回放|Open full route replay/ }).getAttribute('href'))
      .toBe('/routing?request=req-actual%3A5');
    expect(screen.getByText('req-actual:5')).toBeTruthy();
    expect(screen.queryByText('log-row-9')).toBeNull();
  });

  it('omits the replay action for absent or unsafe IDs and for ordinary users', () => {
    for (const request_id of [undefined, 'bad request?x=1']) {
      renderDetail(baseLog({ request_id }));
      expect(screen.queryByRole('link', { name: /查看完整路由回放|Open full route replay/ })).toBeNull();
      expect(screen.getByText('req-1')).toBeTruthy();
      cleanup();
    }
    render(<MemoryRouter><RequestLogDetail log={baseLog({
      request_id: 'req-real', model: 'private-model', origin_model: 'public-model',
      provider: 'private-provider', selected_channel: 'private-route', channel_cost: 19,
    })} admin={false} onClose={vi.fn()} /></MemoryRouter>);
    expect(screen.queryByRole('link', { name: /查看完整路由回放|Open full route replay/ })).toBeNull();
    expect(screen.getByText('public-model')).toBeTruthy();
    expect(screen.queryByText('private-model')).toBeNull();
    expect(screen.queryByText('private-provider')).toBeNull();
    expect(screen.queryByText(/供应商成本|Provider cost/)).toBeNull();
  });

  it('shows exact recorded quota and first byte without inventing a currency amount or cache tokens', () => {
    setQuotaPerYuan(null);
    renderDetail(baseLog({
      cost: 123, first_response_ms: 74, latency_ms: 1_074, cache_hit: true, error_msg: 'cache_hit',
    }));
    expect(screen.getByText(/123 (额度|quota units)/)).toBeTruthy();
    expect(screen.queryByText(/¥/)).toBeNull();
    expect(screen.getByText('74 ms')).toBeTruthy();
    expect(screen.getByText('1074 ms')).toBeTruthy();
    expect(screen.getByText(/已命中|^Hit$/)).toBeTruthy();
    expect(screen.queryByText('cache_hit')).toBeNull();
  });
});

describe('RequestLogDetail procurement costs', () => {
  function costValue(label: RegExp): string | null | undefined {
    return screen.getByText(label).parentElement?.querySelector('.log-detail-value')?.textContent;
  }

  it('withholds legacy or unverified procurement cost and margin', () => {
    renderDetail(baseLog({ cost: 200, channel_cost: 123 }));
    expect(costValue(/^(供应商成本|Provider cost)$/)).toBe('—');
    expect(costValue(/^(利润|Profit)$/)).toBe('—');
  });

  it('distinguishes a configured zero estimate from unknown cost', () => {
    renderDetail(baseLog({ cost: 200, channel_cost: 0, channel_cost_known: true }));
    expect(costValue(/^(供应商成本|Provider cost)$/)).toMatch(/0/);
    expect(costValue(/^(利润|Profit)$/)).not.toBe('—');
  });
});

describe('Customer request receipt', () => {
  it('copies only the first-party request ID and links to the current visible model price', async () => {
    const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    try {
      render(<MemoryRouter><RequestLogDetail log={baseLog({
        id: 'row-private', request_id: 'req-customer:7', model: 'private-provider-model',
        origin_model: 'catalog/model+preview', user_id: 'customer-id', key_id: 'private-key-id',
      })} admin={false} onClose={vi.fn()} /></MemoryRouter>);
      const pricing = screen.getByRole('link', { name: /查看当前模型价格（非本笔扣费）|View current model pricing/ });
      expect(pricing.getAttribute('href')).toBe('/pricing?model=catalog%2Fmodel%2Bpreview');
      const button = screen.getByRole('button', { name: /复制请求编号|Copy request ID/ });
      fireEvent.click(button);
      expect(await screen.findByText(/已复制到剪贴板|Copied to clipboard/)).toBeTruthy();
      expect(copy).toHaveBeenNthCalledWith(1, 'req-customer:7');
      fireEvent.click(button);
      expect(await screen.findByText(/复制失败，请手动选择后复制|Copy failed; please select and copy manually/)).toBeTruthy();
      expect(copy).toHaveBeenNthCalledWith(2, 'req-customer:7');
    } finally {
      copy.mockRestore();
    }
  });

  it('does not offer to copy internal, absent or invalid request identifiers', () => {
    for (const request_id of [undefined, 'bad request?x=1']) {
      render(<MemoryRouter><RequestLogDetail log={baseLog({
        request_id,
      })} admin={false} onClose={vi.fn()} /></MemoryRouter>);
      expect(screen.queryByRole('button', { name: /复制请求编号|Copy request ID/ })).toBeNull();
      expect(screen.getByText('req-1')).toBeTruthy();
      cleanup();
    }
    render(<MemoryRouter><RequestLogDetail log={baseLog({
      request_id: 'req-admin:7',
    })} admin onClose={vi.fn()} /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: /复制请求编号|Copy request ID/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /查看当前模型价格（非本笔扣费）|View current model pricing/ })).toBeNull();
    expect(screen.getByRole('link', { name: /查看完整路由回放|Open full route replay/ })).toBeTruthy();
  });

  it('keeps the customer receipt in recorded quota even when a current currency rate is configured', () => {
    setQuotaPerYuan(200);
    render(<MemoryRouter><RequestLogDetail log={baseLog({
      request_id: 'req-customer', input_tokens: 123, output_tokens: 45, cost: 30,
    })} admin={false} onClose={vi.fn()} /></MemoryRouter>);
    const receipt = screen.getByRole('region', { name: /单笔用量与费用|Request usage and charges/ });
    expect(receipt.textContent).toContain('req-customer');
    expect(receipt.textContent).toContain('123');
    expect(receipt.textContent).toContain('45');
    expect(receipt.textContent).toMatch(/30 (额度|quota units)/);
    expect(receipt.textContent).not.toMatch(/¥|供应商成本|Provider cost/);
  });
});
