/**
 * 维护页的状态与汇总零件（对齐 A2A `ui-shared/maintenance-shared.tsx`）。
 * 概览条、执行记录、逐项明细三处共用同一口径与外观。
 */
import { useRef } from 'react';
import Badge from '../../components/ui/Badge';
import type { MaintenanceItemView, MaintenanceResultStatus, MaintenanceRunView } from '../../types/a2a';
import { resultLabel, runTone, statusLabel, type T } from './format';

export function RowChevron(): JSX.Element {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" focusable="false"
      fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d="m9 5 7 7-7 7" />
    </svg>
  );
}

/** 一次执行的状态（执行中 / 已完成 / 部分失败 / 失败 / 全部跳过 / 执行中断）。 */
export function RunStatus({ t, status, pulse = false }: { t: T; status: string | undefined; pulse?: boolean }): JSX.Element {
  if (!status) return <Badge tone="neutral">{t('暂无记录')}</Badge>;
  return (
    <Badge tone={runTone(status)} className={pulse || status === 'running' ? 'mm-pulse' : undefined}>
      {statusLabel(t, status as never)}
    </Badge>
  );
}

/** 单条明细的结果（成功 / 跳过 / 失败）。 */
export function ItemStatus({ t, item }: { t: T; item: Pick<MaintenanceItemView, 'status'> }): JSX.Element {
  return <Badge tone={item.status === 'refreshed' ? 'success' : item.status === 'failed' ? 'danger' : 'neutral'}>{resultLabel(t, item.status)}</Badge>;
}

/**
 * 明细弹窗的状态分段筛选（对齐 A2A `SegmentedControl`，带计数）：
 * 点选 + 左右方向键 / Home / End 切换，焦点随选中项移动。`all` = 不筛选。
 */
export type StatusFilterValue = MaintenanceResultStatus | 'all';

export function StatusFilter({
  t, value, counts, onChange,
}: {
  t: T;
  value: StatusFilterValue;
  counts: Record<StatusFilterValue, number>;
  onChange(value: StatusFilterValue): void;
}): JSX.Element {
  const options: Array<{ value: StatusFilterValue; label: string }> = [
    { value: 'all', label: t('全部') },
    { value: 'failed', label: t('失败') },
    { value: 'refreshed', label: t('成功') },
    { value: 'skipped', label: t('跳过') },
  ];
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
    let next = -1;
    if (event.key === 'ArrowRight') next = (index + 1) % options.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + options.length) % options.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = options.length - 1;
    if (next < 0) return;
    event.preventDefault();
    onChange(options[next].value);
    refs.current[next]?.focus();
  };
  return (
    <div className="mm-seg" role="tablist" aria-label={t('明细状态筛选')}>
      {options.map((option, index) => (
        <button
          key={option.value}
          ref={(el) => { refs.current[index] = el; }}
          type="button"
          role="tab"
          tabIndex={value === option.value ? 0 : -1}
          aria-selected={value === option.value}
          className={`mm-seg-btn ${value === option.value ? 'is-active' : ''}`}
          onClick={() => onChange(option.value)}
          onKeyDown={(event) => handleKeyDown(event, index)}
        >
          {option.label}
          <span className="mm-seg-count">{counts[option.value]}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * 本次成果：成功 / 跳过 / 失败（对齐 A2A `RunCounts`）。
 * 执行中与执行中断没有逐项结果 —— 给破折号，不显示 0/0/0。
 */
export function RunCounts({ t, run, compact = false }: { t: T; run: MaintenanceRunView; compact?: boolean }): JSX.Element {
  if (run.status === 'running' || run.status === 'interrupted') {
    return (
      <span className="mm-counts" title={run.status === 'running' ? t('维护正在执行，完成后会显示逐项结果') : t('该次执行未完成，没有完整明细')}>
        —
      </span>
    );
  }
  const showFailed = !compact || run.failed > 0;
  return (
    <span className="mm-counts">
      <span>{t('成功')} <b>{run.refreshed}</b></span>
      <span className="mm-counts-sep">·</span>
      <span>{t('跳过')} <b>{run.skipped}</b></span>
      {showFailed ? (
        <>
          <span className="mm-counts-sep">·</span>
          <span className={run.failed ? 'mm-counts-bad' : undefined}>{t('失败')} <b>{run.failed}</b></span>
        </>
      ) : null}
    </span>
  );
}
