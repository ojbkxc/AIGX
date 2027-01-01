/**
 * 维护设置弹窗（对齐 A2A `ui-shared/maintenance-settings.tsx`）。
 *
 * 每项任务：开关 + 执行间隔（分钟）；插件目录检查另含「跟随软件检查计划」与
 * 「自动更新已启用且已签名的插件」两行（autoUpdate 与插件设置共用同一持久化开关）。
 * 保存走 PATCH /api/scheduled-tasks/{id}（{enabled?, interval?, checkMode?, autoUpdate?}）。
 */
import { useId, useRef, useState } from 'react';
import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import Switch from '../../components/ui/Switch';
import { api } from '../../api';
import type { ScheduledTaskPatch } from '../../types';
import type { MaintenanceCheckMode, MaintenanceTaskView } from '../../types/a2a';
import { taskDescription, taskLabel, type T } from './format';

interface Draft {
  enabled: boolean;
  interval: string;
  checkMode: MaintenanceCheckMode;
  autoUpdate: boolean;
}

interface Props {
  t: T;
  tasks: MaintenanceTaskView[];
  onClose(): void;
  onSaved(): void;
  notify(message: string, tone?: 'success' | 'error'): void;
}

const parsedValidInterval = (raw: string, min: number, max: number): number | null => {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return num >= min && num <= max ? num : null;
};

export default function MaintenanceSettingsDialog({ t, tasks, onClose, onSaved, notify }: Props): JSX.Element {
  const formId = useId();
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => Object.fromEntries(tasks.map((task) => [task.id, {
    enabled: task.enabled,
    interval: String(task.interval),
    checkMode: task.checkMode ?? 'custom',
    autoUpdate: task.autoUpdate === true,
  }])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const saving = useRef(false);

  const patch = (id: string, next: Partial<Draft>): void =>
    setDrafts((prev) => ({ ...prev, [id]: { ...prev[id], ...next } }));

  const save = async (): Promise<void> => {
    if (saving.current) return;
    for (const task of tasks) {
      const draft = drafts[task.id];
      if (task.id === 'pluginCatalogCheck' && draft.checkMode === 'follow') continue;
      if (!draft.enabled) continue;
      if (parsedValidInterval(draft.interval, task.min, task.max) === null) {
        setError(t('{{name}}间隔必须是 {{min}}–{{max}} 分钟的整数', { name: taskLabel(t, task.id), min: task.min, max: task.max }));
        return;
      }
    }
    saving.current = true;
    setBusy(true);
    setError('');
    let failed = 0;
    try {
      for (const task of tasks) {
        const draft = drafts[task.id];
        const body: ScheduledTaskPatch = {};
        const interval = parsedValidInterval(draft.interval, task.min, task.max);
        if (task.id === 'pluginCatalogCheck') {
          const modeChanged = draft.checkMode !== (task.checkMode ?? 'custom');
          const intervalChanged = draft.enabled && interval !== null && interval !== task.interval;
          const customChanged = draft.checkMode === 'custom' && (draft.enabled !== task.enabled || intervalChanged);
          const autoUpdateChanged = draft.autoUpdate !== (task.autoUpdate === true);
          if (!modeChanged && !customChanged && !autoUpdateChanged) continue;
          body.checkMode = draft.checkMode;
          if (draft.checkMode === 'custom') {
            if (draft.enabled !== task.enabled) body.enabled = draft.enabled;
            if (intervalChanged && interval !== null) body.interval = interval;
          }
          if (autoUpdateChanged) body.autoUpdate = draft.autoUpdate;
        } else {
          if (draft.enabled !== task.enabled) body.enabled = draft.enabled;
          if (draft.enabled && interval !== null && interval !== task.interval) body.interval = interval;
          if (body.enabled === undefined && body.interval === undefined) continue;
        }
        try {
          const res = await api.patchScheduledTask(task.id, body);
          if (!res?.success) failed += 1;
        } catch {
          failed += 1;
        }
      }
    } finally {
      saving.current = false;
      setBusy(false);
    }
    if (failed > 0) {
      notify(t('部分设置可能已保存，请核对后重试'), 'error');
      onSaved();
      return;
    }
    notify(t('维护设置已保存'));
    onSaved();
    onClose();
  };

  const software = drafts.updateCheck;

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={t('维护设置')}
      disabledClose={busy}
      ariaLabel={t('维护设置')}
      footer={
        <>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onClose}>{t('取消')}</Button>
          <Button type="submit" form={formId} size="sm" disabled={busy}>{busy ? t('保存中…') : t('保存设置')}</Button>
        </>
      }
    >
      <form id={formId} className="mm-settings-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <p className="mm-muted">{t('自动维护与手动执行共用同一份结果记录')}</p>
        {error ? <div className="mm-alert" role="alert">{error}</div> : null}
        <div className="mm-setting-group">
          {tasks.map((task, index) => {
            const draft = drafts[task.id];
            const follow = task.id === 'pluginCatalogCheck' && draft.checkMode === 'follow';
            return (
              <div key={task.id} className={`mm-setting ${index ? 'mm-divided' : ''}`}>
                <div className="mm-setting-heading">
                  <div>
                    <h3>{taskLabel(t, task.id)}</h3>
                    <p>{taskDescription(t, task.id)}</p>
                  </div>
                  {follow ? null : (
                    <Switch
                      checked={draft.enabled}
                      disabled={busy}
                      ariaLabel={taskLabel(t, task.id)}
                      onChange={(enabled) => patch(task.id, { enabled })}
                    />
                  )}
                </div>
                {task.id === 'pluginCatalogCheck' ? (
                  <div className="mm-setting-extra">
                    <div className="mm-setting-row">
                      <span>{t('跟随「软件检查更新」计划')}</span>
                      <Switch
                        checked={follow}
                        disabled={busy}
                        ariaLabel={t('跟随「软件检查更新」计划')}
                        onChange={(checked) => patch(task.id, { checkMode: checked ? 'follow' : 'custom' })}
                      />
                    </div>
                    {follow ? (
                      <p className="mm-muted">
                        {software?.enabled
                          ? t('当前跟随软件计划：已开启，每 {{n}} 分钟', { n: software.interval || task.interval })
                          : t('当前跟随软件计划：已关闭')}
                      </p>
                    ) : null}
                    <div className="mm-setting-row">
                      <span>{t('自动更新已启用且已签名的插件')}</span>
                      <Switch
                        checked={draft.autoUpdate}
                        disabled={busy}
                        ariaLabel={t('自动更新已启用且已签名的插件')}
                        onChange={(autoUpdate) => patch(task.id, { autoUpdate })}
                      />
                    </div>
                    <p className="mm-muted">
                      {t('开启后只自动升级已批准且权限未变化的候选；未批准或权限变化的项仍需人工确认。')}
                    </p>
                  </div>
                ) : null}
                {follow ? null : (
                  <div className="mm-setting-interval">
                    <label htmlFor={`mm-interval-${task.id}`}>{t('执行间隔（分钟）')}</label>
                    <input
                      id={`mm-interval-${task.id}`}
                      type="number"
                      inputMode="numeric"
                      min={task.min}
                      max={task.max}
                      step={1}
                      className="form-input"
                      disabled={busy || !draft.enabled}
                      value={draft.interval}
                      onChange={(event) => patch(task.id, { interval: event.target.value })}
                    />
                    <span className="mm-muted">{t('可填 {{min}}–{{max}}', { min: task.min, max: task.max })}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <p className="mm-muted">{t('关闭自动维护不影响手动执行，也不影响对话请求所需的按需续期。')}</p>
      </form>
    </Modal>
  );
}
