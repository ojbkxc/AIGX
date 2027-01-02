/**
 * 插件包任务区块（对齐 A2A `PluginPackTasksSection`）：
 * - 运行环境：插件级环境操作（如 Antigravity 的 check_cli / install_cli）
 * - 后台维护任务：插件声明的周期任务，可手动「立即执行」同步调用 tasks.run
 *
 * 只展示已启用且声明 `tasks.v1` 的 WASM 插件通过 `tasks.list` 声明的任务；
 * 没有任务（或读取失败且无任务）时不渲染，不伪造任务或运行记录。
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui';
import { listPluginPackTasks, runPluginPackTask, type PluginPackTaskRow } from '../../api/pluginPackTasks';

type RowResult = { tone: 'status' | 'alert'; text: string };

function scheduleText(row: PluginPackTaskRow, t: (key: string, opts?: Record<string, unknown>) => string): string {
  if (row.task.intervalMs != null) {
    const minutes = Math.max(1, Math.round(row.task.intervalMs / 60000));
    return t('每 {{n}} 分钟', { n: minutes });
  }
  const offset = row.task.utcOffsetMinutes;
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  const zone = `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  return t('每日 {{times}}（{{zone}}）', { times: row.task.times.join('、') || '—', zone });
}

function summarize(result: unknown): string {
  if (typeof result === 'string') return result.length > 400 ? `${result.slice(0, 400)}…` : result;
  try {
    const text = JSON.stringify(result);
    return text.length > 400 ? `${text.slice(0, 400)}…` : text;
  } catch {
    return String(result);
  }
}

export default function PluginPackTasksSection({
  providerIds,
  disabled,
}: {
  providerIds: readonly string[];
  disabled?: boolean;
}): JSX.Element | null {
  const { t } = useTranslation();
  const providerKey = providerIds.map((id) => id.toLowerCase()).sort().join('|');
  const [rows, setRows] = useState<PluginPackTaskRow[]>([]);
  const [errors, setErrors] = useState<{ provider: string; message: string }[]>([]);
  const [loadError, setLoadError] = useState('');
  const [busyKey, setBusyKey] = useState('');
  const [results, setResults] = useState<Record<string, RowResult>>({});

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const payload = await listPluginPackTasks(signal);
      if (signal?.aborted) return;
      const wanted = new Set(providerKey.split('|').filter(Boolean));
      setRows(payload.tasks.filter((row) => wanted.has(row.provider.toLowerCase()) && row.category !== 'checkin'));
      setErrors(payload.errors.filter((error) => wanted.has(error.provider.toLowerCase())));
      setLoadError('');
    } catch (error) {
      if (signal?.aborted) return;
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  }, [providerKey]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const run = async (row: PluginPackTaskRow) => {
    const key = `${row.provider}:${row.task.id}`;
    if (disabled || busyKey) return;
    setBusyKey(key);
    setResults((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
    try {
      const response = await runPluginPackTask(row.provider, row.task.id);
      setResults((prev) => ({
        ...prev,
        [key]: { tone: 'status', text: t('执行结果：{{result}}', { result: summarize(response.result) }) },
      }));
    } catch (error) {
      setResults((prev) => ({
        ...prev,
        [key]: { tone: 'alert', text: t('执行失败：{{error}}', { error: error instanceof Error ? error.message : String(error) }) },
      }));
    } finally {
      setBusyKey('');
    }
  };

  const envActions = rows.filter((row) => row.providerLevel);
  const periodicTasks = rows.filter((row) => !row.providerLevel);
  if (rows.length === 0 && errors.length === 0 && !loadError) return null;

  const renderRow = (row: PluginPackTaskRow) => {
    const key = `${row.provider}:${row.task.id}`;
    const busy = busyKey === key;
    const result = results[key];
    const label = row.task.id === 'check_cli'
      ? (busy ? t('执行中…') : t('检测状态'))
      : row.task.id === 'install_cli'
        ? (busy ? t('执行中…') : t('下载 / 更新'))
        : (busy ? t('执行中…') : t('立即执行'));
    return (
      <li key={key} className="plugins-task-row">
        <div className="plugins-task-head">
          <strong>{row.task.label}</strong>
          <code>{row.task.id}</code>
          {!row.task.enabled && <span className="form-hint">{t('已停用')}</span>}
          {scheduleText(row, t) && <span className="form-hint">{scheduleText(row, t)}</span>}
        </div>
        <div className="plugins-badges">
          <Button
            size="xs"
            variant="outline"
            loading={busy}
            disabled={Boolean(disabled) || (Boolean(busyKey) && !busy)}
            onClick={() => void run(row)}
          >
            {label}
          </Button>
        </div>
        {result && (
          <p role={result.tone} className={result.tone === 'alert' ? 'plugins-detail-note' : 'form-hint'} style={{ margin: 0 }}>
            {result.text}
          </p>
        )}
      </li>
    );
  };

  return (
    <div className="plugins-extra-stack" data-testid="plugin-pack-tasks">
      {envActions.length > 0 && (
        <section className="plugins-verify-box" aria-label={t('运行环境')}>
          <div className="plugins-perm-heading">{t('运行环境')}</div>
          <ul className="plugins-task-list">{envActions.map(renderRow)}</ul>
        </section>
      )}
      {periodicTasks.length > 0 && (
        <section className="plugins-verify-box" aria-label={t('后台维护任务')}>
          <div className="plugins-perm-heading">{t('后台维护任务')}</div>
          <ul className="plugins-task-list">{periodicTasks.map(renderRow)}</ul>
        </section>
      )}
      {errors.length > 0 && (
        <p role="alert" className="plugins-detail-note" style={{ margin: 0 }}>
          {t('部分插件任务读取失败：{{detail}}', {
            detail: errors.map((error) => `${error.provider}: ${error.message}`).join('；'),
          })}
        </p>
      )}
      {loadError && rows.length === 0 && (
        <p role="alert" className="plugins-detail-note" style={{ margin: 0 }}>
          {t('插件任务读取失败：{{error}}', { error: loadError })}
        </p>
      )}
    </div>
  );
}
