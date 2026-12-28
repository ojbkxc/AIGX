import { createContext, useContext, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import {
  clearCompletedModelTestTasks,
  computeModelTestProgress,
  focusModelTestTask,
  focusedSingleTask,
  requestAbortModelTestTask,
  useModelTestTasks,
  type ModelTestTask,
} from '../lib/modelTestTasks';
import ModelsBatchTestDialog from './ModelsBatchTestDialog';
import ModelTestResultDialog from './ModelTestResultDialog';

/** 标记全局宿主已存在（App 挂载）；未挂 App 的单测里 ModelManage 会自挂宿主。 */
export const ModelTestHostContext = createContext(false);

export function useHasGlobalModelTestHost(): boolean {
  return useContext(ModelTestHostContext);
}

function CapsuleItem({ task }: { task: ModelTestTask }): JSX.Element {
  const { t } = useTranslation();
  const [, setTick] = useState(0);
  const running = task.kind === 'single' ? task.status === 'running' : task.running;
  useEffect(() => {
    if (!running) return undefined;
    const timer = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  const progress = computeModelTestProgress(task);
  const title = task.kind === 'single'
    ? task.modelId
    : (task.mode === 'connectivity'
      ? t('批量测试（{{n}} 个模型）', { n: task.models.length })
      : t('批量指纹（{{n}} 个模型）', { n: task.models.length }));
  const elapsedSec = Math.max(0, Math.floor(((task.finishedAt ?? Date.now()) - task.startedAt) / 1000));
  const statusText = running
    ? t('进行中')
    : task.aborted
      ? t('已中止')
      : t('已完成');

  return (
    <div
      data-testid={`capsule-item-${task.id}`}
      style={{
        background: 'var(--bg-elevated, #fff)',
        border: '1px solid var(--border-color, rgba(128,128,128,.25))',
        borderRadius: 10,
        padding: '8px 10px',
        boxShadow: '0 6px 20px rgba(0,0,0,.12)',
        display: 'grid',
        gap: 6,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, overflowWrap: 'anywhere' }}>
        {running && <Loader2 size={12} className="spin" />}
        <strong style={{ flex: 1 }}>{title}</strong>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, flexWrap: 'wrap' }}>
        <span>
          {statusText} · {progress.done}/{progress.total} ({progress.pct}%) · {elapsedSec}s
        </span>
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <button type="button" className="btn btn-outline btn-xs" onClick={() => focusModelTestTask(task.id)}>
          {t('恢复测试窗口')}
        </button>
        {running && (
          <button
            type="button"
            className="btn btn-danger btn-xs"
            data-testid={`capsule-abort-${task.id}`}
            onClick={() => requestAbortModelTestTask(task.id)}
          >
            {t('中止后台测试')}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * 模型测试后台任务全局宿主：
 * - 顶栏/右上角后台任务胶囊（列出运行中与最小化未展开的任务，可恢复、中止、清已完成）；
 * - 非最小化批量任务的批量弹窗（含最小化时的 `batch-session` 胶囊）；
 * - 焦点单任务的结果弹窗。
 *
 * 挂在 App ProtectedLayout 后跨页面常驻；ModelManage 在没有全局宿主上下文时自挂一个
 * （保证 ModelManage 单测直接 render 页面即可完整操作）。
 */
export default function ModelTestTaskHost(): JSX.Element {
  const { t } = useTranslation();
  const { tasks, focusedTaskId } = useModelTestTasks();
  const singleFocus = focusedSingleTask(tasks, focusedTaskId);
  const capsuleTasks = tasks.filter((task) => {
    if (task.kind === 'single') return task.status === 'running' || task.minimized;
    return task.started && task.running;
  });
  const hasMinimizedDone = tasks.some((task) => task.status === 'done' && task.minimized);
  const batchTasks = tasks.filter((task) => task.kind === 'batch');

  return (
    <>
      {capsuleTasks.length > 0 && (
        <aside
          aria-label={t('后台模型测试')}
          data-testid="model-test-capsule"
          style={{ position: 'fixed', top: 12, right: 16, zIndex: 1180, display: 'grid', gap: 8, width: 290, maxWidth: 'calc(100vw - 24px)' }}
        >
          {capsuleTasks.map((task) => <CapsuleItem key={task.id} task={task} />)}
          {hasMinimizedDone && (
            <button type="button" className="btn btn-outline btn-xs" onClick={clearCompletedModelTestTasks}>
              {t('清除已完成的后台测试')}
            </button>
          )}
        </aside>
      )}
      {batchTasks.map((task) => (
        <ModelsBatchTestDialog key={task.id} taskId={task.id} />
      ))}
      {singleFocus && (
        <div
          data-testid="single-test-result-host"
          style={{ position: 'fixed', inset: 0, zIndex: 1150, background: 'rgba(0,0,0,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
        >
          <div style={{ position: 'relative', width: 'min(920px, 100%)', height: 'min(760px, 86vh)', display: 'flex' }}>
            <ModelTestResultDialog task={singleFocus} />
          </div>
        </div>
      )}
    </>
  );
}
