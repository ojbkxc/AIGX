// 页面自动刷新控件（beta.7 对齐上游 `page-auto-refresh-controls.tsx`）。
//
// 三条前端 runner 任务（logsAutoRefresh / requestsAutoRefresh / reportAutoRefresh）
// 仍存在后端 `scheduled-tasks` 里，但设置入口从「系统设置 → 定时任务」挪回**各页面
// 自身工具栏**：用户看到自动刷新开关，就在它生效的那一页。读写走
// `GET /api/scheduled-tasks` + `PATCH /api/scheduled-tasks/{id}`，无需后端改动。
//
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { Switch } from './ui';
import { useToast } from './Toast';
import type { ScheduledTaskItem } from '../types';

interface PageAutoRefreshControlProps {
  task: ScheduledTaskItem | undefined;
  onSaved: (saved: ScheduledTaskItem) => Promise<void>;
}

export default function PageAutoRefreshControl({ task, onSaved }: PageAutoRefreshControlProps): JSX.Element | null {
  const { t } = useTranslation();
  const addToast = useToast();
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  if (!task) return null;
  const draft = editing ?? String(task.interval);

  const save = async (patch: { enabled?: boolean; interval?: number }): Promise<void> => {
    setSaving(true);
    try {
      const res = await api.patchScheduledTask(task.id, patch);
      if (!res?.success || !res.data) throw new Error(res?.error?.message || t('自动刷新设置保存失败'));
      await onSaved(res.data);
    } catch (err) {
      // P2-35：保存失败不能静默（开关会弹回、无解释，用户只会反复点）
      addToast(
        `${t('自动刷新设置保存失败')}：${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setEditing(null);
      setSaving(false);
    }
  };

  /** 提交间隔草稿：越界回滚，未变化则跳过 */
  const commitInterval = (): void => {
    if (saving) return;
    const parsed = Number(draft);
    if (!draft || !Number.isInteger(parsed) || parsed < task.min || parsed > task.max) {
      // P2-35：越界不能静默回滚 —— 说明合法范围，用户才知道该填什么
      addToast(t('自动刷新间隔必须在 {{min}}~{{max}} 之间', { min: task.min, max: task.max }), 'error');
      setEditing(null);
      return;
    }
    if (parsed === task.interval) { setEditing(null); return; }
    void save({ interval: parsed });
  };

  return (
    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }} title={t('页面自动刷新')}>
      <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{t('自动刷新')}</span>
      <Switch
        checked={task.enabled}
        onChange={(next) => void save({ enabled: next })}
        disabled={saving}
        ariaLabel={t('页面自动刷新')}
      />
      <input
        type="number"
        className="form-input"
        style={{ width: 64 }}
        min={task.min}
        max={task.max}
        value={draft}
        disabled={saving || !task.enabled}
        onChange={(e) => setEditing(e.target.value)}
        onBlur={commitInterval}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
        aria-label={t('自动刷新间隔（秒）')}
      />
      <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{t('秒')}</span>
    </div>
  );
}
