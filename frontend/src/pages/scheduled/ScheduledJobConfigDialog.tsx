import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TaskExecutionOutcome, TaskPlugin, TaskPluginAction } from '../../api/taskPlugins';
import { Badge, Button, Input, Modal, Select, Switch } from '../../components/ui';
import TaskDynamicForm from '../../components/plugins/TaskDynamicForm';
import {
  TASK_CRON_PRESETS,
  TASK_TIMEZONES,
  manifestOf,
  type TaskJobDraft,
} from './scheduledUtils';

export type CronPreviewState = { ok: boolean; text: string };

export type ScheduledJobConfigDialogProps = {
  draft: TaskJobDraft | null;
  draftPlugin?: TaskPlugin;
  enabledPlugins: readonly TaskPlugin[];
  /** 调度模板导入时的可用性/版本提示（不可用时仍可预填但不可保存）。 */
  templateNotice?: string | null;
  /** AIGX `proxy_supported`（false → 网络代理控件禁用并说明原因）。 */
  proxySupported: boolean;
  /** 代理池中已启用的节点（`GET /api/task-jobs` 的 `proxies`）。 */
  proxies?: readonly { id: string; name: string }[];
  cronPreview: CronPreviewState;
  saving: boolean;
  actionBusyId: string;
  actionOutcome: TaskExecutionOutcome | null;
  onChangeDraft: (updater: (prev: TaskJobDraft) => TaskJobDraft) => void;
  onSelectPlugin: (pluginId: string) => void;
  /** 在编辑器里查看/编辑该任务所用任务插件的脚本（对齐 A2A `onEditPlugin`）。 */
  onEditPlugin?: (plugin: TaskPlugin) => void;
  /** 切换插件级系统通知权限（对齐 A2A `onTogglePluginNotify`）。 */
  onTogglePluginNotify?: (plugin: TaskPlugin, notifyAllowed: boolean) => void;
  onTriggerAction: (action: TaskPluginAction) => Promise<void>;
  onSave: () => void;
  onClose: () => void;
};

/**
 * A2A v3.7.4 `TaskJobConfigDialog` 1:1：
 * 左栏「通用与调度设置」（任务插件 / 名称 / Cron + 快捷预设 + 预览 / 时区 / 超时 / 网络代理 /
 * 网络权限 / 系统通知），右栏「脚本参数与调试」（`TaskDynamicForm`，含动作按钮与结果面板）。
 */
export default function ScheduledJobConfigDialog({
  draft,
  draftPlugin,
  enabledPlugins,
  templateNotice,
  proxySupported,
  proxies = [],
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
  onClose,
}: ScheduledJobConfigDialogProps): JSX.Element {
  const { t } = useTranslation();
  const [preset, setPreset] = useState('');
  const manifest = useMemo(() => manifestOf(draftPlugin), [draftPlugin]);
  const busy = saving || Boolean(actionBusyId);
  const notifyConfigured = Boolean(draftPlugin && draftPlugin.notifyChannel && draftPlugin.notifyChannel !== 'not_configured');
  const captchaConfigured = Boolean(draftPlugin && draftPlugin.captchaChannel && draftPlugin.captchaChannel !== 'not_configured');

  useEffect(() => { setPreset(''); }, [draft?.id, draft?.pluginId]);

  const canSave = Boolean(
    draft
    && draftPlugin
    && draftPlugin.runtimeReady !== false
    && cronPreview.ok
    && draft.cronExpression.trim(),
  );

  const footer = (
    <div className="scheduled-dialog-footer">
      <span className="scheduled-enable-switch">
        <Switch
          checked={draft?.enabled ?? true}
          disabled={busy || !draftPlugin}
          ariaLabel={t('启用定时调度')}
          onChange={(checked) => onChangeDraft((prev) => ({ ...prev, enabled: checked }))}
        />
        <span>{t('保存后启用定时调度')}</span>
      </span>
      <span className="scheduled-footer-spacer" />
      <Button variant="outline" disabled={busy} onClick={onClose}>{t('关闭')}</Button>
      <Button loading={saving} disabled={busy || !canSave} onClick={onSave}>{t('保存配置')}</Button>
    </div>
  );

  return (
    <Modal
      open={draft !== null}
      onClose={() => { if (!busy) onClose(); }}
      title={draft?.id ? t('配置与操作任务') : t('新建定时任务')}
      size="xl"
      disabledClose={busy}
      footer={footer}
    >
      {draft ? (
        <div className="scheduled-dialog-grid">
          <div className="scheduled-dialog-col scheduled-dialog-col-left">
            {templateNotice ? <div className="scheduled-alert" role="alert">{templateNotice}</div> : null}
            <div className="scheduled-dialog-section-title">{t('通用与调度设置')}</div>
            <div className="scheduled-field">
              <span className="scheduled-label">{t('任务插件')}</span>
              {draft.id ? (
                <div className="scheduled-plugin-fixed">
                  <span>{draftPlugin?.name || draft.pluginId}</span>
                  {draftPlugin && onEditPlugin && draftPlugin.source !== 'official' ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      title={t('在编辑器中查看/编辑该任务插件的脚本声明')}
                      onClick={() => onEditPlugin(draftPlugin)}
                    >
                      {t('编辑插件')}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <Select
                  aria-label={t('任务插件')}
                  value={draft.pluginId}
                  onChange={(event) => { if (event.target.value) onSelectPlugin(event.target.value); }}
                >
                  {!draftPlugin ? (
                    <option value={draft.pluginId}>{draft.pluginId}</option>
                  ) : null}
                  {enabledPlugins.map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </Select>
              )}
            </div>

            <div className="scheduled-field">
              <label className="scheduled-label" htmlFor="job-name-input">{t('任务名称')}</label>
              <Input
                id="job-name-input"
                value={draft.name}
                placeholder={t('例如：主号每日签到')}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  onChangeDraft((prev) => ({ ...prev, name: value }));
                }}
              />
            </div>

            <div className="scheduled-cron-box">
              <div className="scheduled-field">
                <div className="scheduled-cron-head">
                  <label className="scheduled-label" htmlFor="job-cron-input">{t('定时规则（Cron）')}</label>
                  <select
                    aria-label={t('快捷预设')}
                    value={preset}
                    onChange={(event) => {
                      const value = event.target.value;
                      setPreset(value);
                      if (value) onChangeDraft((prev) => ({ ...prev, cronExpression: value }));
                    }}
                  >
                    <option value="">{t('快捷预设')}</option>
                    {TASK_CRON_PRESETS.map((item) => (
                      <option key={item.cron} value={item.cron}>{t(item.label)}</option>
                    ))}
                  </select>
                </div>
                <Input
                  id="job-cron-input"
                  className="scheduled-mono"
                  value={draft.cronExpression}
                  placeholder="0 9 * * *"
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    onChangeDraft((prev) => ({ ...prev, cronExpression: value }));
                  }}
                />
                {cronPreview.text ? (
                  <span className={cronPreview.ok ? 'scheduled-hint scheduled-hint-ok' : 'scheduled-hint scheduled-hint-err'} role="status">
                    {cronPreview.text}
                  </span>
                ) : null}
              </div>

              <div className="scheduled-form-grid">
                <div className="scheduled-field">
                  <label className="scheduled-label" htmlFor="job-timezone-select">{t('时区')}</label>
                  <Select
                    id="job-timezone-select"
                    aria-label={t('时区')}
                    value={draft.timezone}
                    onChange={(event) => {
                      const value = event.currentTarget.value;
                      onChangeDraft((prev) => ({ ...prev, timezone: value || 'Asia/Shanghai' }));
                    }}
                  >
                    {!TASK_TIMEZONES.includes(draft.timezone) && (
                      <option value={draft.timezone}>{draft.timezone}</option>
                    )}
                    {TASK_TIMEZONES.map((tz) => (
                      <option key={tz} value={tz}>{tz}</option>
                    ))}
                  </Select>
                </div>
                <div className="scheduled-field">
                  <label className="scheduled-label" htmlFor="job-timeout-input">{t('超时（秒）')}</label>
                  <Input
                    id="job-timeout-input"
                    type="number"
                    min={1}
                    max={300}
                    value={String(draft.timeoutSeconds)}
                    onChange={(event) => {
                      const raw = event.currentTarget.value.trim();
                      if (!raw) {
                        onChangeDraft((prev) => ({
                          ...prev,
                          timeoutSeconds: prev.timeoutSeconds >= 1 ? prev.timeoutSeconds : 1,
                        }));
                        return;
                      }
                      const num = Number(raw);
                      if (!Number.isFinite(num)) return;
                      const clamped = Math.min(300, Math.max(1, Math.round(num)));
                      onChangeDraft((prev) => ({ ...prev, timeoutSeconds: clamped }));
                    }}
                  />
                </div>
              </div>

              <div className="scheduled-field">
                <span className="scheduled-label">{t('网络代理')}</span>
                {proxySupported ? (
                  <Select
                    aria-label={t('网络代理')}
                    value={draft.proxyId || '__system__'}
                    onChange={(event) => {
                      const value = event.currentTarget.value;
                      onChangeDraft((prev) => ({ ...prev, proxyId: value === '__system__' ? '' : value }));
                    }}
                  >
                    <option value="__system__">{t('不使用代理（直连）')}</option>
                    {proxies.map((proxy) => (
                      <option key={proxy.id} value={proxy.id}>{proxy.name}</option>
                    ))}
                  </Select>
                ) : (
                  <>
                    <Select aria-label={t('网络代理')} value="__unsupported__" disabled onChange={() => undefined}>
                      <option value="__unsupported__">{t('不支持')}</option>
                    </Select>
                    <p className="scheduled-hint">{t('AIGX 没有任务网络代理池，任务执行不走代理。')}</p>
                  </>
                )}
              </div>
            </div>

            {draftPlugin ? (
              <div className="scheduled-perm-box">
                <div>
                  <span>{t('网络权限')}：</span>
                  {draftPlugin.domains.length > 0 ? (
                    draftPlugin.domains.map((domain) => (
                      <Badge key={domain} tone="neutral" className="scheduled-domain">{domain}</Badge>
                    ))
                  ) : (
                    <span>{t('不联网')}</span>
                  )}
                </div>
                {draftPlugin.declaresNotify ? (
                  <div className="scheduled-perm-row">
                    <span>
                      {t('允许系统通知')}
                      {!notifyConfigured && (
                        <span className="scheduled-hint"> · {t('AIGX 通知中心未启用或未配置可用渠道（Telegram / Slack / Webhook / Bark），当前不可开启')}</span>
                      )}
                      {notifyConfigured && draftPlugin.notifyAllowed === true && (
                        <span className="scheduled-hint"> · {t('由已批准脚本声明的 notify 权限启用，通知经通知中心投递')}</span>
                      )}
                    </span>
                    <Switch
                      checked={notifyConfigured && draftPlugin.notifyAllowed === true}
                      disabled={!notifyConfigured || !onTogglePluginNotify}
                      ariaLabel={t('允许系统通知')}
                      title={notifyConfigured ? undefined : t('AIGX 通知中心未启用或未配置可用渠道（Telegram / Slack / Webhook / Bark）')}
                      onChange={(checked) => onTogglePluginNotify?.(draftPlugin, checked)}
                    />
                  </div>
                ) : null}
                {draftPlugin.declaresCaptcha ? (
                  <div className="scheduled-perm-row">
                    <span>
                      {t('允许人机验证')}
                      {!captchaConfigured && (
                        <span className="scheduled-hint"> · {t('AIGX 管理台未接入人机验证通道，触发时记为需人工处理')}</span>
                      )}
                      {captchaConfigured && draftPlugin.captchaAllowed === true && (
                        <span className="scheduled-hint"> · {t('由已批准脚本声明的 captcha 权限启用，验证码请求在「定时任务」页由管理员作答')}</span>
                      )}
                    </span>
                    <Switch
                      checked={captchaConfigured && draftPlugin.captchaAllowed === true}
                      disabled={!captchaConfigured}
                      ariaLabel={t('允许人机验证')}
                      title={captchaConfigured ? undefined : t('AIGX 管理台未接入人机验证通道，触发时记为需人工处理')}
                      onChange={() => undefined}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="scheduled-dialog-col">
            <div className="scheduled-dialog-section-title">
              <span>{t('脚本参数与调试')}</span>
              {draftPlugin ? <span className="scheduled-meta">v{draftPlugin.version}</span> : null}
            </div>
            {draftPlugin && manifest ? (
              <TaskDynamicForm
                manifest={manifest}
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
                    clearSecrets: prev.clearSecrets.includes(key) ? prev.clearSecrets : [...prev.clearSecrets, key],
                  }));
                }}
                onTriggerAction={onTriggerAction}
                disabled={saving}
              />
            ) : (
              <div className="scheduled-alert" role="status">
                {t('该任务关联的插件未安装，请先重新安装插件后再配置参数。')}
              </div>
            )}
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
