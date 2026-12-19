/**
 * 破甲 · 模型套甲总览面板：图片 / 生图模型（image_model）的徽标与提示。
 *
 * 钉住三件事：
 * 1. image_model=true 的行显示「图片模型」徽标 +「与文本模型同口径套用预设（含通用兜底）」说明；
 * 2. 旧后端（rows 没有 image_model 字段）不报错，不显示图片徽标/说明，
 *    原有徽标、统计与筛选口径不变；
 * 3. 统计「已套甲 / 未套甲」仍用后端给的 covered / uncovered（不按 image_model 重算）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import type { PurgeCoverageRow } from '../types';
import { PurgeCoveragePanel } from './purge-coverage-panel';

const t = ((key: string, params?: Record<string, string | number>): string =>
  params
    ? Object.entries(params).reduce(
        (acc, [k, v]) => acc.split(`{{${k}}}`).join(String(v)),
        key,
      )
    : key) as unknown as TFunction;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const mocks = vi.hoisted(() => ({
  getPurgeCoverage: vi.fn(),
}));

vi.mock('../api', () => ({
  api: { getPurgeCoverage: mocks.getPurgeCoverage },
}));

function row(over: Partial<PurgeCoverageRow> = {}): PurgeCoverageRow {
  return {
    model: 'gpt-image-1',
    provider: 'openai_compatible',
    owned_by: 'openai',
    match_kind: 'exact',
    preset_id: 'p1',
    preset_title: '图片预设',
    in_fallback: false,
    ...over,
  };
}

function payload(rows: PurgeCoverageRow[], over: Record<string, unknown> = {}) {
  const covered = rows.filter((r) => r.match_kind !== 'none').length;
  return {
    data: {
      rows,
      total: rows.length,
      covered,
      uncovered: rows.length - covered,
      flags: { enabled: true, auto_preset: true, universal_fallback: true, pinned_id: '' },
      ...over,
    },
  };
}

function renderPanel(): ReturnType<typeof render> {
  return render(<PurgeCoveragePanel t={t} />);
}

describe('PurgeCoveragePanel image models', () => {
  beforeEach(() => {
    mocks.getPurgeCoverage.mockReset();
  });

  it('image_model=true 的行显示图片徽标与「同口径含通用兜底」说明', async () => {
    mocks.getPurgeCoverage.mockResolvedValue(payload([row({ image_model: true })]));
    const view = renderPanel();
    await waitFor(() => expect(view.getByTestId('purge-coverage-row')).toBeTruthy());
    expect(view.getByTestId('purge-coverage-image-badge').textContent).toBe('图片模型');
    expect(view.getByTestId('purge-coverage-image-note').textContent).toBe('与文本模型同口径套用预设（含通用兜底）');
  });

  it('图片模型 match_kind=none 也显示同口径说明（通用兜底开着时会是 universal 档，不再特殊提示）', async () => {
    mocks.getPurgeCoverage.mockResolvedValue(
      payload([row({ image_model: true, match_kind: 'none', preset_id: null, preset_title: null })]),
    );
    const view = renderPanel();
    await waitFor(() => expect(view.getByTestId('purge-coverage-row')).toBeTruthy());
    const note = view.getByTestId('purge-coverage-image-note').textContent ?? '';
    expect(note).toBe('与文本模型同口径套用预设（含通用兜底）');
    expect(note).not.toContain('不生效');
  });

  it('旧后端缺 image_model 字段 → 不报错、不出现图片徽标/说明，统计口径不变', async () => {
    // 故意不传 image_model（模拟旧后端 JSON）
    const rows = [row({ match_kind: 'exact' }), row({ model: 'flux', match_kind: 'none', preset_id: null, preset_title: null })];
    mocks.getPurgeCoverage.mockResolvedValue(payload(rows));
    const view = renderPanel();
    await waitFor(() => expect(view.getAllByTestId('purge-coverage-row')).toHaveLength(2));
    expect(view.queryByTestId('purge-coverage-image-badge')).toBeNull();
    expect(view.queryByTestId('purge-coverage-image-note')).toBeNull();
    // 统计仍按后端 covered/uncovered（1 已套 / 1 未套）
    const stats = view.getByTestId('purge-coverage-stats').textContent ?? '';
    expect(stats).toContain('已套甲：1');
    expect(stats).toContain('未套甲：1');
  });

  it('混合行：只有 image_model=true 的行带图片徽标与说明', async () => {
    mocks.getPurgeCoverage.mockResolvedValue(
      payload([
        row({ model: 'gpt-4o', image_model: false }),
        row({ model: 'flux', image_model: true, match_kind: 'none', preset_id: null, preset_title: null }),
        row({ model: 'dall-e-3' }),
      ]),
    );
    const view = renderPanel();
    await waitFor(() => expect(view.getAllByTestId('purge-coverage-row')).toHaveLength(3));
    expect(view.getAllByTestId('purge-coverage-image-badge')).toHaveLength(1);
    const imageNotes = view.getAllByTestId('purge-coverage-image-note');
    expect(imageNotes).toHaveLength(1);
    expect(imageNotes[0].textContent ?? '').toContain('通用兜底');
    const stats = view.getByTestId('purge-coverage-stats').textContent ?? '';
    expect(stats).toContain('已套甲：2');
    expect(stats).toContain('未套甲：1');
  });

  it('「图片模型」筛选只留下 image_model=true 的行（旧后端缺字段的行被滤掉）', async () => {
    mocks.getPurgeCoverage.mockResolvedValue(
      payload([
        row({ model: 'gpt-4o', image_model: false }),
        row({ model: 'flux', image_model: true, match_kind: 'none', preset_id: null, preset_title: null }),
        row({ model: 'dall-e-3' }),
      ]),
    );
    const view = renderPanel();
    await waitFor(() => expect(view.getAllByTestId('purge-coverage-row')).toHaveLength(3));
    fireEvent.click(view.getByTestId('purge-coverage-tab-image'));
    await waitFor(() => expect(view.getAllByTestId('purge-coverage-row')).toHaveLength(1));
    expect(view.getByTestId('purge-coverage-row').textContent ?? '').toContain('flux');
    // 切回全部 → 三行都回来
    fireEvent.click(view.getByTestId('purge-coverage-tab-all'));
    await waitFor(() => expect(view.getAllByTestId('purge-coverage-row')).toHaveLength(3));
  });

  it('未套甲行有「去预设库配置」快捷按钮：点它只触发一次 onRowClick（不冒泡重复跳）', async () => {
    const onRowClick = vi.fn();
    mocks.getPurgeCoverage.mockResolvedValue(
      payload([
        row({ model: 'flux', image_model: true, match_kind: 'none', preset_id: null, preset_title: null }),
        row({ model: 'gpt-4o', image_model: false, match_kind: 'exact' }),
      ]),
    );
    const view = render(<PurgeCoveragePanel t={t} onRowClick={onRowClick} />);
    await waitFor(() => expect(view.getAllByTestId('purge-coverage-row')).toHaveLength(2));
    // 只有 match_kind=none 的行有配置按钮
    expect(view.getAllByTestId('purge-coverage-row-configure')).toHaveLength(1);
    fireEvent.click(view.getByTestId('purge-coverage-row-configure'));
    expect(onRowClick).toHaveBeenCalledTimes(1);
    expect(onRowClick.mock.calls[0][0]).toMatchObject({ model: 'flux' });
  });

  it('没有 onRowClick 时不渲染配置按钮（不可点的按钮比没有更糟）', async () => {
    mocks.getPurgeCoverage.mockResolvedValue(
      payload([row({ model: 'flux', image_model: true, match_kind: 'none', preset_id: null, preset_title: null })]),
    );
    const view = renderPanel();
    await waitFor(() => expect(view.getByTestId('purge-coverage-row')).toBeTruthy());
    expect(view.queryByTestId('purge-coverage-row-configure')).toBeNull();
  });

  it('存在图片模型时提示通用兜底的 token 代价（约 6 KB 通用预设正文前插）', async () => {
    mocks.getPurgeCoverage.mockResolvedValue(
      payload([row({ model: 'flux', image_model: true, match_kind: 'universal' })]),
    );
    const view = renderPanel();
    await waitFor(() => expect(view.getByTestId('purge-coverage-row')).toBeTruthy());
    const hint = view.getByTestId('purge-coverage-image-token-hint').textContent ?? '';
    expect(hint).toContain('6 KB');
    expect(hint).toContain('exact/pinned');
  });

  it('没有图片模型时不渲染 token 提示', async () => {
    mocks.getPurgeCoverage.mockResolvedValue(payload([row({ model: 'gpt-4o', image_model: false })]));
    const view = renderPanel();
    await waitFor(() => expect(view.getByTestId('purge-coverage-row')).toBeTruthy());
    expect(view.queryByTestId('purge-coverage-image-token-hint')).toBeNull();
  });

  it('行上展示本进程最近一次实际命中时间；没有记录时给明确中文提示', async () => {
    mocks.getPurgeCoverage.mockResolvedValue(payload([
      row({ model: 'gpt-6.3-astra', preset_id: 'openai-gpt-6-3-astra', last_hit_at: 1700000000 }),
      row({ model: 'gpt-6.2-sol', preset_id: 'openai-gpt-6-2-sol' }),
    ]));
    const view = renderPanel();
    await waitFor(() => expect(view.getAllByTestId('purge-coverage-row')).toHaveLength(2));
    const hits = view.getAllByTestId('purge-coverage-last-hit');
    expect(hits[0].textContent).toMatch(/^最近命中：/);
    expect(hits[0].textContent).not.toBe('最近命中：—');
    expect(hits[1].textContent).toBe('本进程尚无命中记录');
  });
});
