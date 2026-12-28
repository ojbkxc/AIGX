/**
 * StickyRebindDialog — 会话粘滞强制改绑（对照 A2A v3.7.4 routing-sticky.tsx）。
 *
 * 后端契约锚点：src/api/admin/routing_sticky_rebind.rs
 *   GET  /api/routing/sticky/candidates?id=… → {id, model, currentCandidateId, version, tenant, notice, candidates[]}
 *   POST /api/routing/sticky/rebind          → {id, candidateId, expectedVersion}
 *
 * 用例保护的不变量（每一条都对应一次真实事故或契约风险）：
 * 1. 候选按「不可选/当前绑定」禁用，只有「可选且非当前」才允许确认；
 * 2. expectedVersion 取**候选列表回执**的 version（不是行上的 version），保证 CAS 口径；
 * 3. 租户不可用（missing/disabled/unverified）或后端 notice → 整块禁止改绑并显示原因；
 * 4. 空候选 / 搜索无匹配 → 明确空态，不显示假成功；
 * 5. 改绑失败（409 版本冲突等）→ 错误可见并自动重拉候选；
 * 6. 成功后回调 onRebound（调用方刷新列表）。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import type { ReactElement } from 'react';

const apiMock = vi.hoisted(() => ({
  getRouteStickyCandidates: vi.fn(),
  rebindRouteSticky: vi.fn(),
}));
vi.mock('../api', () => ({ api: apiMock }));

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock('./Toast', () => ({
  useToast: () => (msg: string, tone?: string): void => toastSpy(msg, tone),
}));

import StickyRebindDialog from './StickyRebindDialog';
import type { RouteStickyEntry } from '../types/routing-replay';

const ID = `sess-abc\u001fglm-5.1`;

function entry(over: Partial<RouteStickyEntry> = {}): RouteStickyEntry {
  return {
    id: ID,
    generation: 'epoch:3',
    version: 3,
    channel_id: 'ch-cur',
    channel_name: '当前渠道',
    expires_at: 1_700_000_600,
    updated_at: 1_700_000_000,
    ...over,
  };
}

function candidates(over: Record<string, unknown> = {}): {
  success: true;
  data: Record<string, unknown>;
} {
  return {
    success: true,
    data: {
      id: ID,
      model: 'glm-5.1',
      currentCandidateId: 'ch-cur',
      version: 7,
      tenant: { apiKeyId: 'key-1', apiKeyName: '财务对账 Key', status: 'active' },
      notice: null,
      candidates: [
        {
          candidateId: 'ch-cur',
          channelId: 'ch-cur',
          channelName: '当前渠道',
          provider: 'openai_compatible',
          providerLabel: 'OpenAI 兼容',
          current: true,
          selectable: true,
          state: 'usable',
          reason: '',
        },
        {
          candidateId: 'ch-b',
          channelId: 'ch-b',
          channelName: '备用渠道 B',
          provider: 'anthropic',
          providerLabel: 'Anthropic',
          current: false,
          selectable: true,
          state: 'usable',
          reason: '',
        },
        {
          candidateId: 'ch-c',
          channelId: 'ch-c',
          channelName: '冷却渠道 C',
          provider: 'anthropic',
          providerLabel: 'Anthropic',
          current: false,
          selectable: false,
          state: 'cooldown',
          reason: '渠道冷却中',
        },
      ],
      ...over,
    },
  };
}

function renderDialog(onRebound = vi.fn(), onClose = vi.fn()): ReturnType<typeof render> {
  return render(
    (<StickyRebindDialog entry={entry()} onRebound={onRebound} onClose={onClose} />) as ReactElement,
  );
}

describe('StickyRebindDialog（强制改绑）', () => {
  beforeEach(() => {
    apiMock.getRouteStickyCandidates.mockReset();
    apiMock.rebindRouteSticky.mockReset();
    toastSpy.mockReset();
  });
  afterEach(() => cleanup());

  it('候选按提供商分组，当前绑定与不可选条目被禁用', async () => {
    apiMock.getRouteStickyCandidates.mockResolvedValue(candidates());
    const { container } = renderDialog();
    await waitFor(() => expect(container.ownerDocument.querySelectorAll('.sr-rebind-group .sr-rebind-item')).toHaveLength(3));
    expect(apiMock.getRouteStickyCandidates).toHaveBeenCalledWith(ID);
    const items = [...container.ownerDocument.querySelectorAll<HTMLButtonElement>('.sr-rebind-group .sr-rebind-item')];
    const current = items.find((b) => b.textContent?.includes('当前渠道'))!;
    const disabled = items.find((b) => b.textContent?.includes('冷却渠道 C'))!;
    expect(current.disabled).toBe(true);
    expect(current.classList.contains('is-current')).toBe(true);
    expect(disabled.disabled).toBe(true);
    // 确认按钮在未选择时禁用
    const confirm = container.ownerDocument.querySelector<HTMLButtonElement>('[data-testid="sticky-rebind-confirm"]')!;
    expect(confirm.disabled).toBe(true);
  });

  it('选中可用候选后按候选列表回执的 version 提交改绑，并回调 onRebound', async () => {
    apiMock.getRouteStickyCandidates.mockResolvedValue(candidates());
    apiMock.rebindRouteSticky.mockResolvedValue({
      success: true,
      data: {
        id: ID,
        model: 'glm-5.1',
        channelId: 'ch-b',
        channelName: '备用渠道 B',
        provider: 'anthropic',
        providerLabel: 'Anthropic',
        version: 8,
        same: false,
      },
    });
    const onRebound = vi.fn().mockResolvedValue(undefined);
    const { container } = renderDialog(onRebound);
    await waitFor(() => expect(container.ownerDocument.querySelectorAll('.sr-rebind-group .sr-rebind-item')).toHaveLength(3));
    const target = container.ownerDocument.querySelector<HTMLButtonElement>('.sr-rebind-group [data-candidate-id="ch-b"]')!;
    fireEvent.click(target);
    expect(target.getAttribute('aria-pressed')).toBe('true');
    const confirm = container.ownerDocument.querySelector<HTMLButtonElement>('[data-testid="sticky-rebind-confirm"]')!;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(apiMock.rebindRouteSticky).toHaveBeenCalledTimes(1));
    // expectedVersion 必须取候选列表的 version(7)，而不是行上的 version(3)
    expect(apiMock.rebindRouteSticky).toHaveBeenCalledWith({
      id: ID,
      candidateId: 'ch-b',
      expectedVersion: 7,
    });
    await waitFor(() => expect(onRebound).toHaveBeenCalledTimes(1));
  });

  it('租户已删除 → notice 显示且确认被禁用', async () => {
    apiMock.getRouteStickyCandidates.mockResolvedValue(
      candidates({ tenant: { apiKeyId: 'key-1', apiKeyName: null, status: 'missing' }, candidates: [] }),
    );
    const { container } = renderDialog();
    await waitFor(() => expect(screen.getByText(/Key 已删除/)).toBeTruthy());
    expect(container.ownerDocument.querySelectorAll('.sr-rebind-group .sr-rebind-item')).toHaveLength(0);
    const confirm = container.ownerDocument.querySelector<HTMLButtonElement>('[data-testid="sticky-rebind-confirm"]')!;
    expect(confirm.disabled).toBe(true);
  });

  it('后端 notice（原 Key 无权访问该模型）优先展示，整块禁止改绑', async () => {
    apiMock.getRouteStickyCandidates.mockResolvedValue(
      candidates({ notice: '原请求的网关 Key 当前无权访问该模型。', candidates: [] }),
    );
    renderDialog();
    await waitFor(() => expect(screen.getByText('原请求的网关 Key 当前无权访问该模型。')).toBeTruthy());
  });

  it('改绑 409 版本冲突 → 错误可见且自动重拉候选', async () => {
    apiMock.getRouteStickyCandidates.mockResolvedValue(candidates());
    apiMock.rebindRouteSticky.mockRejectedValue(
      Object.assign(new Error('粘滞绑定版本已变化（当前版本 9），请重新读取后再改绑'), { status: 409 }),
    );
    const { container } = renderDialog();
    await waitFor(() => expect(container.ownerDocument.querySelectorAll('.sr-rebind-group .sr-rebind-item')).toHaveLength(3));
    const first = apiMock.getRouteStickyCandidates.mock.calls.length;
    fireEvent.click(container.ownerDocument.querySelector<HTMLButtonElement>('.sr-rebind-group [data-candidate-id="ch-b"]')!);
    fireEvent.click(container.ownerDocument.querySelector<HTMLButtonElement>('[data-testid="sticky-rebind-confirm"]')!);
    await waitFor(() => expect(container.ownerDocument.querySelector('.sr-rebind-error')?.textContent).toContain('版本已变化'));
    await waitFor(() =>
      expect(apiMock.getRouteStickyCandidates.mock.calls.length).toBeGreaterThan(first),
    );
  });

  it('搜索无匹配 → 明确空态', async () => {
    apiMock.getRouteStickyCandidates.mockResolvedValue(candidates());
    const { container } = renderDialog();
    await waitFor(() => expect(container.ownerDocument.querySelectorAll('.sr-rebind-group .sr-rebind-item')).toHaveLength(3));
    fireEvent.change(container.ownerDocument.querySelector('.sr-rebind-search input[type="search"]')!, { target: { value: 'zzz' } });
    await waitFor(() => expect(screen.getByText('没有匹配的候选渠道')).toBeTruthy());
  });

  it('候选接口失败 → 错误 + 重试按钮', async () => {
    apiMock.getRouteStickyCandidates.mockRejectedValueOnce(new Error('网络错误'));
    const { container } = renderDialog();
    await waitFor(() => expect(container.ownerDocument.querySelector('.sr-rebind-error')?.textContent).toContain('网络错误'));
    apiMock.getRouteStickyCandidates.mockResolvedValue(candidates());
    fireEvent.click(container.ownerDocument.querySelector<HTMLButtonElement>('.sr-rebind-error button')!);
    await waitFor(() => expect(container.ownerDocument.querySelectorAll('.sr-rebind-group .sr-rebind-item')).toHaveLength(3));
  });

  it('提供商分组支持折叠/展开、一键折叠全部，搜索时自动展开命中分组', async () => {
    apiMock.getRouteStickyCandidates.mockResolvedValue(candidates());
    const { container } = renderDialog();
    const heads = () => [...container.ownerDocument.querySelectorAll<HTMLButtonElement>('button.sr-rebind-group-head')];
    await waitFor(() => expect(heads()).toHaveLength(2));

    const openAiHead = heads().find((b) => b.textContent?.includes('OpenAI 兼容'))!;
    expect(openAiHead.getAttribute('aria-expanded')).toBe('true');

    // 点击组头折叠该提供商
    fireEvent.click(openAiHead);
    expect(heads().find((b) => b.textContent?.includes('OpenAI 兼容'))!.getAttribute('aria-expanded')).toBe('false');
    expect(container.ownerDocument.querySelectorAll('.sr-rebind-item')).toHaveLength(2);

    // 搜索命中已折叠分组时强制展开；清空后恢复折叠状态
    const input = container.ownerDocument.querySelector('input[aria-label="搜索提供商、渠道或映射目标模型"]')!;
    fireEvent.change(input, { target: { value: '当前渠道' } });
    expect(heads()).toHaveLength(1);
    expect(heads()[0].getAttribute('aria-expanded')).toBe('true');
    expect(container.ownerDocument.body.textContent).toContain('当前渠道');

    // 只剩单个分组时不显示批量折叠按钮；多分组命中时按钮禁用（A2A 同口径）
    expect(screen.queryByRole('button', { name: '折叠全部' })).toBeNull();
    fireEvent.change(input, { target: { value: '渠道' } });
    expect(heads().length).toBeGreaterThan(1);
    expect(screen.getByRole('button', { name: '折叠全部' })).toHaveProperty('disabled', true);
    fireEvent.change(input, { target: { value: '' } });
    expect(heads().find((b) => b.textContent?.includes('OpenAI 兼容'))!.getAttribute('aria-expanded')).toBe('false');

    // 当前仅 OpenAI 一组折叠（未全部折叠）→ 显示折叠全部；一键收起全部后再一键展开
    expect(heads().find((b) => b.textContent?.includes('OpenAI 兼容'))!.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: '折叠全部' }));
    expect(heads().every((b) => b.getAttribute('aria-expanded') === 'false')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '展开全部' }));
    expect(heads().every((b) => b.getAttribute('aria-expanded') === 'true')).toBe(true);
  });
});
