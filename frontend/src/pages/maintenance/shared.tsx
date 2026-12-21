/**
 * 维护页的状态与汇总零件（对齐 A2A `ui-shared/maintenance-shared.tsx`）。
 * 概览条、执行记录、逐项明细三处共用同一口径与外观。
 */
import Badge from '../../components/ui/Badge';
import type { MaintenanceItemView, MaintenanceRunView } from '../../types/a2a';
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
