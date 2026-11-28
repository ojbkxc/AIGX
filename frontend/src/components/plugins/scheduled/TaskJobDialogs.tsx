/**
 * 定时任务实例配置弹窗（对齐 A2A `ui-shared/task-job-dialogs.tsx` 的
 * TaskJobConfigDialog）。
 *
 * 左栏：任务插件选择 / 任务名称 / Cron + 时区 + 超时 / 网络代理 / 权限声明；
 * 右栏：按插件声明渲染的动态表单（含状态摘要与自定义按钮）。
 *
 * 新建任务时如果还没有保存，点「自定义按钮」会先落库再执行（与上游一致），
 * 因为 `onAction` 需要一个真实 job 来承载加密密钥与登录态。
 */
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { Badge, Button, Input, Select, Switch } from '../../ui';
import TaskDynamicForm from './TaskDynamicForm';
import { formatTaskDateTime, formatTaskDuration } from './task-shared';
import {
  TASK_CRON_PRESETS,
  TASK_TIMEZONES,
  type SandboxOutcome,
  type TaskActionDef,
  type TaskJob,
  type TaskPlugin,
  type TaskProxyOption,
} from '../../../types/task-plugins';

/** 编辑态草稿：与 TaskJob 对齐，额外带「待清空密钥」与「已保存密钥」快照 */
export interface TaskJobDraft {
  id: string | null;
  pluginId: string;
  name: string;
  cronExpression: string;
  timezone: string;
  timeoutSeconds: number;
  proxyId: string;
  enabled: boolean;
  values: Record<string, unknown>;
  savedSecrets: Record<string, boolean>;
  clearSecrets: string[];
  statusSummary: Record<string, string>;
}

export function TaskJobConfigDialog({
  draft,
  draftPlugin,
  enabledPlugins,
  proxies,
  cronPreview,
  saving,
  actionBusyId,
  actionOutcome,
  onChangeDraft,
  onSelectPlugin,
  onEditPlugin,
  onTogglePluginNotify,
  onTriggerAction,
  onSave,
  onPreview,
  onClose,
}: {
  draft: TaskJobDraft | null;
  draftPlugin?: TaskPlugin;
  enabledPlugins: TaskPlugin[];
  proxies: TaskProxyOption[];
  cronPreview: { ok: boolean; text: string };
  saving: boolean;
  actionBusyId: string;
  actionOutcome: SandboxOutcome | null;
  onChangeDraft: (updater: (prev: TaskJobDraft) => TaskJobDraft) => void;
  onSelectPlugin: (pluginId: string) => void;
  onEditPlugin: (plugin: TaskPlugin) => void;
  onTogglePluginNotify: (plugin: TaskPlugin, allowed: boolean) => void;
  onTriggerAction: (action: TaskActionDef) => Promise<void>;
  onSave: () => void;
  /** 编辑器试跑（POST /api/task-plugins/preview，沙箱内执行，不落库） */
  onPreview: () => void;
  onClose: () => void;
}): JSX.Element | null {
  const { t } = useTranslation();
  if (!draft) return null;
  const busy = saving || Boolean(actionBusyId);

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={draft.id ? t('配置与操作任务') : t('新建定时任务')}
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div className="modal tjc-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h3>{draft.id ? t('配置与操作任务') : t('新建定时任务')}</h3>
          <button
            className="modal-close"
            aria-label={t('关闭')}
            disabled={busy}
            onClick={onClose}
          >
            &times;
          </button>
        </div>

        <div className="tjc-body">
          {/* 左栏：通用与调度设置 */}
          <div className="tjc-col tjc-col-left">
            <div className="tjc-section-title">{t('通用与调度设置')}</div>

            <div className="tpf-field">
              <span className="tpf-label">{t('任务插件')}</span>
              {draft.id ? (
                <div className="tjc-perm-row" style={{ justifyContent: 'space-between' }}>
                  <span style={{ color: 'var(--text-1)', fontWeight: 500 }}>
                    {draftPlugin?.name || draft.pluginId}
                  </span>
                  {draftPlugin && draftPlugin.source !== 'official' ? (
                    <button type="button" className="tpf-link-btn" onClick={() => onEditPlugin(draftPlugin)}>
                      {t('编辑插件')}
                    </button>
                  ) : null}
                </div>
              ) : (
                <Select
                  value={draft.pluginId}
                  aria-label={t('任务插件')}
                  onChange={(e) => {
                    const val = e.currentTarget.value;
                    if (val) onSelectPlugin(val);
                  }}
                >
                  {enabledPlugins.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </Select>
              )}
            </div>

            <div className="tpf-field">
              <span className="tpf-label">{t('任务名称')}</span>
              <Input
                value={draft.name}
                aria-label={t('任务名称')}
                placeholder={t('例如：主号每日签到')}
                onChange={(e) => {
                  const val = e.currentTarget.value;
                  onChangeDraft((prev) => ({ ...prev, name: val }));
                }}
              />
            </div>

            <div className="tjc-sched-box">
              <div className="tpf-field">
                <div className="tpf-field-head">
                  <span className="tpf-label">{t('定时规则（Cron）')}</span>
                  <Select
                    value=""
                    aria-label={t('快捷预设')}
                    style={{ width: 132, fontSize: 11.5 }}
                    onChange={(e) => {
                      const val = e.currentTarget.value;
                      if (val) onChangeDraft((prev) => ({ ...prev, cronExpression: val }));
                    }}
                  >
                    <option value="">{t('快捷预设')}</option>
                    {TASK_CRON_PRESETS.map((preset) => (
                      <option key={preset.cron} value={preset.cron}>
                        {t(preset.label)}
                      </option>
                    ))}
                  </Select>
                </div>
                <Input
                  value={draft.cronExpression}
                  aria-label={t('定时规则（Cron）')}
                  className="tjops-cron"
                  style={{ fontFamily: 'ui-monospace, monospace', fontSize: 12 }}
                  placeholder="0 9 * * *"
                  onChange={(e) => {
                    const val = e.currentTarget.value;
                    onChangeDraft((prev) => ({ ...prev, cronExpression: val }));
                  }}
                />
                {cronPreview.text ? (
                  <span className={`tjc-cron-preview ${cronPreview.ok ? 'is-ok' : 'is-bad'}`}>
                    {cronPreview.text}
                  </span>
                ) : null}
              </div>

              <div className="tjc-row2">
                <div className="tpf-field">
                  <span className="tpf-label">{t('时区')}</span>
                  <Select
                    value={draft.timezone}
                    aria-label={t('时区')}
                    onChange={(e) =>
                      onChangeDraft((prev) => ({ ...prev, timezone: e.currentTarget.value || 'Asia/Shanghai' }))
                    }
                  >
                    {TASK_TIMEZONES.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="tpf-field">
                  <span className="tpf-label">{t('超时（秒）')}</span>
                  <Input
                    type="number"
                    min={1}
                    max={300}
                    aria-label={t('超时（秒）')}
                    value={String(draft.timeoutSeconds)}
                    onChange={(e) => {
                      const num = Number(e.currentTarget.value);
                      onChangeDraft((prev) => ({
                        ...prev,
                        timeoutSeconds: Number.isFinite(num) ? num : 60,
                      }));
                    }}
                  />
                </div>
              </div>

              <div className="tpf-field">
                <span className="tpf-label">{t('网络代理')}</span>
                <Select
                  value={draft.proxyId || '__direct__'}
                  aria-label={t('网络代理')}
                  onChange={(e) => {
                    const val = e.currentTarget.value;
                    onChangeDraft((prev) => ({
                      ...prev,
                      proxyId: !val || val === '__direct__' ? '' : val,
                    }));
                  }}
                >
                  <option value="__direct__">{t('直连（不使用代理）')}</option>
                  {proxies.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} ({item.protocol})
                    </option>
                  ))}
                </Select>
              </div>
            </div>

            {draftPlugin ? (
              <div className="tjc-perms">
                <div className="tjc-perm-row">
                  <span>{t('网络权限')}：</span>
                  {draftPlugin.domains.length > 0 ? (
                    <span className="tjc-perm-domains">
                      {draftPlugin.domains.map((domain) => (
                        <Badge key={domain} tone="neutral">{domain}</Badge>
                      ))}
                    </span>
                  ) : (
                    <span>{t('不联网')}</span>
                  )}
                </div>
                {draftPlugin.declaresNotify ? (
                  <div className="tjc-notify-row">
                    <span>{t('允许系统通知')}</span>
                    <Switch
                      checked={draftPlugin.notifyAllowed}
                      ariaLabel={t('允许系统通知')}
                      onChange={(next) => onTogglePluginNotify(draftPlugin, next)}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* 右栏：脚本参数与调试 */}
          <div className="tjc-col">
            <div className="tpf-field-head">
              <span className="tjc-section-title">{t('脚本参数与调试')}</span>
              {draftPlugin ? <span className="tpf-hint">v{draftPlugin.version}</span> : null}
            </div>
            {draftPlugin ? (
              <TaskDynamicForm
                plugin={draftPlugin}
                values={draft.values}
                savedSecrets={draft.savedSecrets}
                statusSummary={draft.statusSummary}
                busyActionId={actionBusyId}
                outcome={actionOutcome}
                onChange={(key, value) => {
                  onChangeDraft((prev) => ({
                    ...prev,
                    values: { ...prev.values, [key]: value },
                    clearSecrets: prev.clearSecrets.filter((item) => item !== key),
                  }));
                }}
                onClearSecret={(key) => {
                  onChangeDraft((prev) => ({
                    ...prev,
                    values: { ...prev.values, [key]: '' },
                    savedSecrets: { ...prev.savedSecrets, [key]: false },
                    clearSecrets: prev.clearSecrets.includes(key)
                      ? prev.clearSecrets
                      : [...prev.clearSecrets, key],
                  }));
                }}
                onTriggerAction={onTriggerAction}
              />
            ) : (
              <div className="tpf-alert is-warning">
                {t('该任务关联的插件未安装，请先重新安装插件后再配置参数。')}
              </div>
            )}
          </div>
        </div>

        <div className="tjc-footer">
          <label className="tjc-footer-enable">
            <Switch
              checked={draft.enabled}
              ariaLabel={t('启用定时调度')}
              onChange={(next) => onChangeDraft((prev) => ({ ...prev, enabled: next }))}
            />
            <span>{t('保存后启用定时调度')}</span>
          </label>
          <span className="tjc-footer-spacer" />
          <Button
            variant="outline"
            disabled={busy || !draftPlugin}
            onClick={onPreview}
          >
            {actionBusyId === '__preview__' ? <Loader2 size={13} className="tpf-spin" /> : null}
            {t('试跑（不保存）')}
          </Button>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t('关闭')}
          </Button>
          <Button disabled={busy || !draftPlugin} onClick={onSave}>
            {saving ? <Loader2 size={13} className="tpf-spin" /> : null}
            {t('保存配置')}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** 运行记录抽屉（对齐 A2A TaskJobHistorySheet；右侧滑出，移动端占满宽度） */
export function TaskJobHistoryDrawer({
  job,
  runs,
  loading,
  onClose,
  onRefresh,
  onClear,
}: {
  job: TaskJob | null;
  runs: import('../../../types/task-plugins').TaskJobRun[];
  loading: boolean;
  onClose: () => void;
  onRefresh: () => void;
  onClear: () => void;
}): JSX.Element | null {
  const { t } = useTranslation();
  if (!job) return null;
  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('运行记录')}
      style={{ alignItems: 'stretch', justifyContent: 'flex-end' }}
      onClick={onClose}
    >
      <div className="truns-panel" onClick={(e) => e.stopPropagation()}>
        <div className="truns-head">
          <div>
            <h3>
              {t('运行记录')} · {job.name}
            </h3>
            <p>{t('最多保留最近 50 条执行日志')}</p>
          </div>
          <button className="modal-close" aria-label={t('关闭')} onClick={onClose}>
            &times;
          </button>
        </div>
        <div className="truns-tools">
          <Button variant="outline" size="sm" disabled={loading} onClick={onRefresh}>
            {t('刷新')}
          </Button>
          <Button variant="danger" size="sm" disabled={runs.length === 0} onClick={onClear}>
            {t('清空记录')}
          </Button>
        </div>
        <div className="truns-list">
          {loading ? (
            <div className="loading">{t('正在加载记录…')}</div>
          ) : runs.length === 0 ? (
            <p className="tpk-empty-hint">
              {t('暂无运行记录。点击任务行的「运行」或等待定时调度触发后，日志会显示在这里。')}
            </p>
          ) : (
            runs.map((run) => (
              <div key={run.id} className="truns-item">
                <div className="truns-item-head">
                  <span className="truns-item-badges">
                    <Badge
                      tone={
                        run.status === 'success'
                          ? 'success'
                          : run.status === 'failed'
                            ? 'danger'
                            : 'info'
                      }
                    >
                      {run.status === 'success'
                        ? t('成功')
                        : run.status === 'failed'
                          ? t('失败')
                          : t('运行中')}
                    </Badge>
                    <Badge tone="neutral">
                      {run.triggerType === 'schedule'
                        ? t('定时触发')
                        : run.triggerType === 'manual'
                          ? t('手动运行')
                          : run.triggerLabel || t('按钮操作')}
                    </Badge>
                  </span>
                  <span className="truns-item-time">
                    {formatTaskDateTime(run.startedAt)}
                    {run.durationMs !== null ? ` · ${formatTaskDuration(run.durationMs)}` : ''}
                  </span>
                </div>
                {run.error ? <div className="truns-error">{run.error}</div> : null}
                {run.output ? <pre className="truns-output">{run.output}</pre> : null}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
