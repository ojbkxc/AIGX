/**
 * 左侧「维护项目」主控栏（对齐 A2A `ui-shared/maintenance-summary.tsx`）：
 * 展示全部维护任务健康度，并支持点选联动筛选右侧执行记录。
 */
import { Loader2 } from 'lucide-react';
import Badge from '../../components/ui/Badge';
import Button from '../../components/ui/Button';
import type { MaintenanceRunView, MaintenanceTaskView } from '../../types/a2a';
import {
  actionLabel, duration, hasFailures, shortStamp, stamp, taskDescription, taskLabel, type T,
} from './format';
import { RunCounts, RunStatus } from './shared';

type TaskRow = {
  task: MaintenanceTaskView;
  run: MaintenanceRunView | undefined;
  running: boolean;
  failed: boolean;
};

interface Props {
  t: T;
  tasks: MaintenanceTaskView[];
  latest: Partial<Record<string, MaintenanceRunView>>;
  busy: string;
  selectedTaskId: string;
  onSelectTask(id: string): void;
  onRun(id: string): void;
  onShowLatest(id: string): void;
}

export default function MaintenanceSummary({
  t, tasks, latest, busy, selectedTaskId, onSelectTask, onRun, onShowLatest,
}: Props): JSX.Element {
  const rows: TaskRow[] = tasks.map((task) => {
    const run = latest[task.id];
    const running = task.running || busy === task.id;
    const failed = !running && Boolean(run) && (run!.status === 'failed' || run!.status === 'partial' || hasFailures(run!));
    return { task, run, running, failed };
  });
  const failedCount = rows.filter((row) => row.failed).length;

  const schedule = ({ task }: TaskRow): JSX.Element => {
    const follow = task.id === 'pluginCatalogCheck' && task.checkMode === 'follow';
    // 优先用后端调度摘要（如「每日 09:00」「每 10 分钟」），与 A2A accountWarmup 同口径；
    // 缺省时回退到开关 + 间隔 + 下次执行。
    if (!task.enabled) {
      return <>{follow ? t('跟随软件（已关闭）') : task.scheduleSummary || t('自动维护已关闭')}</>;
    }
    if (task.id === 'accountWarmup') {
      const mode = task.scheduleMode === 'on_reset' ? t('满额触发') : task.scheduleMode === 'hourly' ? t('按小时') :
        task.scheduleMode === 'daily' ? t('按天') : t('按周');
      return <>{mode}{task.nextRunAt && task.scheduleMode !== 'on_reset' ?
        <span title={stamp(task.nextRunAt)}> · {t('下次：{{time}}', { time: shortStamp(task.nextRunAt) })}</span> : null}</>;
    }
    if (task.scheduleSummary) {
      return (
        <>
          {follow ? <>{t('跟随软件')}<span className="mm-sep">·</span></> : null}
          <span>{task.scheduleSummary}</span>
          {task.nextRunAt ? (
            <>
              <span className="mm-sep">·</span>
              <span title={stamp(task.nextRunAt)}>{t('下次：{{time}}', { time: shortStamp(task.nextRunAt) })}</span>
            </>
          ) : null}
        </>
      );
    }
    const cooling = Boolean(task.retryAt && task.retryAt > Date.now());
    return (
      <>
        {follow ? <>{t('跟随软件')}<span className="mm-sep">·</span></> : null}
        {t('每 {{n}} 分钟', { n: task.interval })}
        <span className="mm-sep">·</span>
        {cooling
          ? <span className="mm-cooldown" title={stamp(task.retryAt)}>{t('冷却至 {{time}}', { time: shortStamp(task.retryAt) })}</span>
          : <span title={stamp(task.nextRunAt)}>{t('下次：{{time}}', { time: shortStamp(task.nextRunAt) })}</span>}
      </>
    );
  };

  return (
    <div className="mm-card mm-sidebar">
      <div className="mm-sidebar-head">
        <span className="mm-sidebar-title">{t('维护项目')}</span>
        {failedCount > 0 ? <Badge tone="danger">{t('{{n}} 项失败', { n: failedCount })}</Badge> : null}
      </div>

      <div className="mm-all-wrap">
        <button
          type="button"
          aria-current={selectedTaskId === '' ? 'true' : undefined}
          onClick={() => onSelectTask('')}
          className={`mm-all-item ${selectedTaskId === '' ? 'is-active' : ''}`}
        >
          <span>{t('全部维护项')}</span>
          <span className="mm-all-count">{rows.length}</span>
        </button>
      </div>

      <div className="mm-task-list">
        {rows.map((row) => {
          const isActive = selectedTaskId === row.task.id;
          return (
            <div
              key={row.task.id}
              role="button"
              tabIndex={0}
              aria-current={isActive ? 'true' : undefined}
              onClick={() => onSelectTask(row.task.id)}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onSelectTask(row.task.id);
                }
              }}
              className={`mm-task-item ${isActive ? 'is-active' : ''} ${row.failed && !isActive ? 'is-failed' : ''}`}
            >
              <div className="mm-task-head">
                <div className="mm-task-name-wrap">
                  <span className="mm-summary-name" title={taskDescription(t, row.task.id)}>
                    {taskLabel(t, row.task.id)}
                  </span>
                  <RunStatus t={t} status={row.running ? 'running' : row.run?.status} pulse={row.running} />
                </div>
                <Button
                  size="xs"
                  variant={row.failed ? 'primary' : 'outline'}
                  disabled={Boolean(busy) || row.task.running}
                  onClick={(event) => {
                    event.stopPropagation();
                    onRun(row.task.id);
                  }}
                >
                  {row.running ? <Loader2 size={11} className="mm-spin" /> : null}
                  {row.running ? t('执行中…') : actionLabel(t, row.task.id)}
                </Button>
              </div>

              <div className="mm-task-meta">
                <div className="mm-task-meta-main">
                  {row.run
                    ? <RunCounts t={t} run={row.run} compact />
                    : (
                      <span className="mm-summary-line" title={row.task.lastResult ?? undefined}>
                        {row.task.lastResult ? t('此前仅有汇总，尚无逐项记录') : t('尚未执行维护')}
                      </span>
                    )}
                </div>
                {row.run ? (
                  <span className="mm-task-time" title={stamp(row.run.startedAt)}>
                    {shortStamp(row.run.startedAt)} · {duration(t, row.run.durationMs)}
                  </span>
                ) : null}
              </div>

              <div className="mm-task-foot">
                <div className="mm-task-schedule">{schedule(row)}</div>
                <div className="mm-task-links">
                  <button
                    type="button"
                    className="mm-task-link"
                    disabled={!row.run}
                    onClick={(event) => {
                      event.stopPropagation();
                      onShowLatest(row.task.id);
                    }}
                  >
                    {t('查看结果')}
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
