import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, Modal } from '../../components/ui';
import TaskDynamicForm from '../../components/plugins/TaskDynamicForm';
import { manifestOf } from './scheduledUtils';
import {
  TASK_FIELD_TYPE_LABELS,
  parseTaskPluginFileLocal,
  serializeTaskPluginFile,
  templateLoginCheckin,
  templateWebWatch,
} from './scheduledScriptTemplates';
import type { TaskExecutionOutcome, TaskPlugin, TaskPluginField } from '../../api/taskPlugins';

export type ScriptEditorState = {
  mode: 'import' | 'edit';
  id: string | null;
  revision: number | null;
  script: string;
};

export type ScheduledScriptDialogProps = {
  editor: ScriptEditorState | null;
  parsing: boolean;
  parseError: string | null;
  parsed: TaskPlugin | null;
  saving: boolean;
  /** Raw scripts are immutable within one editor session; callers only pass `script` to save. */
  onChangeScript: (script: string) => void;
  onPickFile: (file: File) => void;
  onSave: () => void;
  onClose: () => void;
  /** Whether this backend supports sandbox trial-runs (`/api/task-plugins/preview`). */
  previewSupported?: boolean;
  /** Honest reason shown in place of the trial-run button when unsupported. */
  previewReason?: string;
  /** Backend preview call (import-mode only, header declaration + body). */
  onPreview?: (rawScript: string, actionId: string | null, values: Record<string, unknown>) => Promise<{
    outcome: TaskExecutionOutcome;
    storage?: Record<string, string>;
    rawScript?: string;
  }>;
};

type EditorTab = 'visual' | 'basic' | 'code';

function failedOutcome(msg: string): TaskExecutionOutcome {
  return {
    success: false, uncertain: false, durationMs: 0, output: '', error: msg,
    message: null, level: 'error', qrText: null, qrImageDataUrl: null,
    imageDataUrl: null, statusPatch: null, patchForm: null, storageUpdated: false,
  };
}

/**
 * 单文件任务脚本导入 / 编辑弹窗（对齐 A2A `task-plugin-editor` 三页签）。
 *
 * - 「可视化界面」：套用账密登录签到 / 网页监控通知模板，编辑表单输入项、
 *   自定义按钮、只读状态项；右侧用 `TaskDynamicForm` 渲染真实预览。
 * - 「信息与权限」：名称、标识、版本、默认 Cron / 时区 / 超时、域名白名单。
 * - 「脚本代码」：粘贴分享脚本文本；后端 `/api/task-plugins/parse` 实时校验头部
 *   声明；解析成功后「同步到界面」把声明带进可视化视图。
 *
 * 只会以 `script` 保存为**停用草稿**：不安装、不审批、不运行、不携带任务参数或密钥。
 */
export default function ScheduledScriptDialog({
  editor,
  parsing,
  parseError,
  parsed,
  saving,
  onChangeScript,
  onPickFile,
  onSave,
  onClose,
  previewSupported = false,
  previewReason,
  onPreview,
}: ScheduledScriptDialogProps): JSX.Element {
  const { t } = useTranslation();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [tab, setTab] = useState<EditorTab>('code');
  const [localPlugin, setLocalPlugin] = useState<TaskPlugin | null>(null);
  const [localSeeded, setLocalSeeded] = useState(false);
  const [previewValues, setPreviewValues] = useState<Record<string, unknown>>({});
  const [previewOutcome, setPreviewOutcome] = useState<TaskExecutionOutcome | null>(null);
  const [previewLogs, setPreviewLogs] = useState('');
  const [previewBusy, setPreviewBusy] = useState('');
  const [newDomain, setNewDomain] = useState('');

  const sessionKey = editor ? `${editor.mode}:${editor.id ?? ''}` : '';
  useEffect(() => {
    setTab('code');
    setLocalPlugin(null);
    setLocalSeeded(false);
    setPreviewValues({});
    setPreviewOutcome(null);
    setPreviewLogs('');
    setPreviewBusy('');
    setNewDomain('');
  }, [sessionKey]);

  const isEdit = editor?.mode === 'edit';
  const busy = saving || parsing;
  const script = editor?.script ?? '';
  // 本地显式选过模板/点过「同步到界面」时优先用本地插件；否则跟随后端解析结果。
  const basePlugin = localSeeded ? localPlugin : (parsed ?? localPlugin);
  const previewPlugin = basePlugin
    ?? (script.trim() ? parseTaskPluginFileLocal(script, templateLoginCheckin()).plugin : null);
  const manifest = manifestOf(previewPlugin ?? undefined);

  const mutatePlugin = (updater: (prev: TaskPlugin) => TaskPlugin) => {
    const base = localSeeded ? localPlugin : (parsed ?? localPlugin ?? previewPlugin);
    if (!base) return;
    const next = updater(base);
    setLocalSeeded(true);
    setLocalPlugin(next);
    onChangeScript(serializeTaskPluginFile(next));
  };

  const updateField = (index: number, patch: Partial<TaskPluginField>) => {
    mutatePlugin(prev => ({
      ...prev,
      fields: prev.fields.map((item, i) => {
        if (i !== index) return item;
        const merged: TaskPluginField = { ...item, ...patch };
        if (patch.type === 'password') merged.secret = true;
        if ((patch.type === 'select' || patch.type === 'segmented' || patch.type === 'multiselect')
          && (!merged.options || merged.options.length === 0)) {
          merged.options = [{ value: 'option1', label: t('选项 1') }, { value: 'option2', label: t('选项 2') }];
        }
        return merged;
      }),
    }));
  };

  const runPreview = async (actionId: string | null) => {
    if (!onPreview || !script.trim()) return;
    setPreviewBusy(actionId ?? '__schedule__');
    setPreviewOutcome(null);
    try {
      const res = await onPreview(script, actionId, previewValues);
      setPreviewOutcome(res.outcome);
      setPreviewLogs(
        [res.outcome.output, res.outcome.error ? `[error] ${res.outcome.error}` : '']
          .filter(Boolean).join('\n') || t('执行完成，无日志输出'),
      );
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      setPreviewOutcome(failedOutcome(msg));
      setPreviewLogs(`[error] ${msg}`);
    } finally {
      setPreviewBusy('');
    }
  };

  const tabs: Array<{ key: EditorTab; label: string }> = [
    { key: 'visual', label: t('可视化界面') },
    { key: 'basic', label: t('信息与权限') },
    { key: 'code', label: t('脚本代码') },
  ];

  const applyTemplate = (seeded: TaskPlugin) => {
    setLocalPlugin(seeded);
    setLocalSeeded(true);
    setTab('visual');
    onChangeScript(serializeTaskPluginFile(seeded));
  };

  return (
    <Modal
      open={editor !== null}
      onClose={() => { if (!saving) onClose(); }}
      title={isEdit ? t('编辑任务脚本草稿') : t('导入任务脚本')}
      size="xl"
      disabledClose={saving}
      footer={(
        <div className="scheduled-dialog-footer">
          <span className="scheduled-meta">
            {isEdit ? t('保存会更新当前版本的脚本并递增草稿修订号') : t('导入只生成停用草稿，不安装、不审批、不运行')}
          </span>
          <span className="scheduled-footer-spacer" />
          <Button variant="outline" disabled={saving} onClick={onClose}>{t('关闭')}</Button>
          <Button loading={saving} disabled={busy || !editor || !script.trim()} onClick={onSave}>
            {t('保存为停用草稿')}
          </Button>
        </div>
      )}
    >
      {editor ? (
        <div className="scheduled-script-dialog" data-testid="scheduled-script-dialog">
          <div className="scheduled-script-toolbar">
            <div className="scheduled-tabs" role="tablist" aria-label={t('插件编辑视图')}>
              {tabs.map(item => (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={tab === item.key}
                  className="scheduled-tab"
                  onClick={() => setTab(item.key)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept=".js,.mjs,.txt,text/javascript,application/javascript"
              className="scheduled-file-input"
              aria-label={t('读取本地脚本文件')}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (file) onPickFile(file);
              }}
            />
            <Button variant="outline" size="sm" disabled={saving} onClick={() => fileInputRef.current?.click()}>
              {t('读取本地脚本文件')}
            </Button>
            {isEdit && editor.id ? (
              <span className="scheduled-meta">{t('草稿标识：{{id}}', { id: editor.id })}</span>
            ) : (
              <>
                <Button variant="outline" size="sm" onClick={() => applyTemplate(templateLoginCheckin())}>
                  {t('套用：账密登录签到模板')}
                </Button>
                <Button variant="outline" size="sm" onClick={() => applyTemplate(templateWebWatch())}>
                  {t('套用：网页监控通知模板')}
                </Button>
              </>
            )}
          </div>

          <div className="scheduled-script-columns">
            <div className="scheduled-script-main">
              {tab === 'code' ? (
                <>
                  <textarea
                    className="scheduled-script-area"
                    aria-label={t('任务脚本')}
                    spellCheck={false}
                    value={script}
                    placeholder={t('粘贴或读取单文件任务脚本（/* @agent2api-task-plugin ... */）')}
                    onChange={(event) => {
                      setLocalSeeded(false);
                      setLocalPlugin(null);
                      onChangeScript(event.currentTarget.value);
                    }}
                  />
                  <div className="scheduled-script-preview" role="status">
                    {parsing ? (
                      <span className="scheduled-meta">{t('正在解析脚本头部…')}</span>
                    ) : parseError ? (
                      <span className="scheduled-hint scheduled-hint-err">{parseError}</span>
                    ) : parsed ? (
                      <div className="scheduled-script-parsed">
                        <Badge tone="neutral">{parsed.name || parsed.id}</Badge>
                        <code className="scheduled-meta">{parsed.id}</code>
                        <Badge tone="info">v{parsed.version}</Badge>
                        <span className="scheduled-meta">
                          {t('默认 Cron：{{cron}} · 时区：{{tz}}', {
                            cron: parsed.defaultCron || '—',
                            tz: parsed.defaultTimezone || '—',
                          })}
                        </span>
                        <Badge tone="neutral">
                          {t('界面声明：{{fields}} 个输入项 · {{actions}} 个按钮', {
                            fields: parsed.fields.length,
                            actions: parsed.actions.length,
                          })}
                        </Badge>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => { setLocalPlugin(parsed); setLocalSeeded(true); setTab('visual'); }}
                        >
                          {t('同步到界面')}
                        </Button>
                      </div>
                    ) : (
                      <span className="scheduled-meta">{t('输入脚本后将实时校验头部声明')}</span>
                    )}
                  </div>
                </>
              ) : tab === 'basic' && previewPlugin ? (
                <div className="scheduled-script-basic">
                  <label className="scheduled-field">
                    <span className="scheduled-label">{t('插件名称')}</span>
                    <input
                      type="text"
                      value={previewPlugin.name}
                      onChange={(event) => mutatePlugin(prev => ({ ...prev, name: event.currentTarget.value }))}
                    />
                  </label>
                  <label className="scheduled-field">
                    <span className="scheduled-label">{t('插件标识')}</span>
                    <input
                      type="text"
                      value={previewPlugin.id}
                      disabled={isEdit}
                      onChange={(event) => mutatePlugin(prev => ({ ...prev, id: event.currentTarget.value }))}
                    />
                  </label>
                  <label className="scheduled-field">
                    <span className="scheduled-label">{t('版本号')}</span>
                    <input
                      type="text"
                      value={previewPlugin.version}
                      onChange={(event) => mutatePlugin(prev => ({ ...prev, version: event.currentTarget.value }))}
                    />
                  </label>
                  <label className="scheduled-field">
                    <span className="scheduled-label">{t('默认 Cron')}</span>
                    <input
                      type="text"
                      className="scheduled-mono"
                      value={previewPlugin.defaultCron}
                      onChange={(event) => mutatePlugin(prev => ({ ...prev, defaultCron: event.currentTarget.value }))}
                    />
                  </label>
                  <label className="scheduled-field">
                    <span className="scheduled-label">{t('默认时区')}</span>
                    <input
                      type="text"
                      value={previewPlugin.defaultTimezone}
                      onChange={(event) => mutatePlugin(prev => ({ ...prev, defaultTimezone: event.currentTarget.value }))}
                    />
                  </label>
                  <label className="scheduled-field">
                    <span className="scheduled-label">{t('默认超时（秒）')}</span>
                    <input
                      type="number"
                      min={1}
                      max={300}
                      value={String(previewPlugin.defaultTimeout)}
                      onChange={(event) => mutatePlugin(prev => ({
                        ...prev,
                        defaultTimeout: Math.min(300, Math.max(1, Math.round(Number(event.currentTarget.value) || 30))),
                      }))}
                    />
                  </label>
                  <div className="scheduled-field scheduled-field-wide">
                    <span className="scheduled-label">{t('允许访问的网址白名单')}</span>
                    <div className="scheduled-domain-list">
                      {previewPlugin.domains.map(domain => (
                        <Badge key={domain} tone="neutral">
                          {domain}
                          <button
                            type="button"
                            className="scheduled-domain-remove"
                            aria-label={t('移除域名 {{domain}}', { domain })}
                            onClick={() => mutatePlugin(prev => ({ ...prev, domains: prev.domains.filter(item => item !== domain) }))}
                          >
                            ×
                          </button>
                        </Badge>
                      ))}
                    </div>
                    <div className="scheduled-domain-add">
                      <input
                        type="text"
                        value={newDomain}
                        placeholder="api.example.com"
                        aria-label={t('添加域名')}
                        onChange={(event) => setNewDomain(event.currentTarget.value)}
                      />
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          const clean = newDomain.trim().toLowerCase();
                          if (!clean) return;
                          mutatePlugin(prev => ({
                            ...prev,
                            domains: prev.domains.includes(clean) ? prev.domains : [...prev.domains, clean],
                          }));
                          setNewDomain('');
                        }}
                      >
                        {t('添加域名')}
                      </Button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="scheduled-script-visual" data-testid="scheduled-script-visual">
                  <div className="scheduled-script-visual-head">
                    <span className="scheduled-label">{t('表单输入项')}</span>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => mutatePlugin(prev => ({
                        ...prev,
                        fields: [
                          ...prev.fields,
                          {
                            key: `field_${prev.fields.length + 1}`,
                            label: t('输入项 {{n}}', { n: prev.fields.length + 1 }),
                            type: 'text', placeholder: '', description: '', required: false, secret: false,
                            group: 'basic', defaultValue: null, min: null, max: null, unit: '', options: [], when: null,
                          },
                        ],
                      }))}
                    >
                      {t('添加输入项')}
                    </Button>
                  </div>
                  {(previewPlugin?.fields ?? []).map((field, index) => (
                    <div className="scheduled-field-row" key={`${field.key}-${index}`}>
                      <label className="scheduled-field">
                        <span className="scheduled-label">{t('字段标识')}</span>
                        <input
                          type="text"
                          value={field.key}
                          onChange={(event) => updateField(index, { key: event.currentTarget.value })}
                        />
                      </label>
                      <label className="scheduled-field">
                        <span className="scheduled-label">{t('显示名称')}</span>
                        <input
                          type="text"
                          value={field.label}
                          onChange={(event) => updateField(index, { label: event.currentTarget.value })}
                        />
                      </label>
                      <label className="scheduled-field">
                        <span className="scheduled-label">{t('控件类型')}</span>
                        <select
                          value={field.type}
                          onChange={(event) => updateField(index, { type: event.currentTarget.value as TaskPluginField['type'] })}
                        >
                          {TASK_FIELD_TYPE_LABELS.map(item => (
                            <option key={item.value} value={item.value}>{t(item.label)}</option>
                          ))}
                        </select>
                      </label>
                      <label className="scheduled-checkbox">
                        <input
                          type="checkbox"
                          checked={Boolean(field.required)}
                          onChange={(event) => updateField(index, { required: event.currentTarget.checked })}
                        />
                        {t('必填')}
                      </label>
                      <label className="scheduled-checkbox">
                        <input
                          type="checkbox"
                          checked={Boolean(field.secret || field.type === 'password')}
                          onChange={(event) => updateField(index, { secret: event.currentTarget.checked })}
                        />
                        {t('加密')}
                      </label>
                      <Button
                        variant="ghost"
                        size="xs"
                        className="scheduled-danger"
                        onClick={() => mutatePlugin(prev => ({ ...prev, fields: prev.fields.filter((_, i) => i !== index) }))}
                      >
                        {t('删除')}
                      </Button>
                    </div>
                  ))}
                  <div className="scheduled-script-visual-head">
                    <span className="scheduled-label">{t('自定义操作按钮')}</span>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => mutatePlugin(prev => ({
                        ...prev,
                        actions: [
                          ...prev.actions,
                          {
                            id: `action_${prev.actions.length + 1}`,
                            label: t('按钮 {{n}}', { n: prev.actions.length + 1 }),
                            variant: 'outline', placement: 'footer', attachToField: null, confirm: null, cooldownSeconds: null,
                          },
                        ],
                      }))}
                    >
                      {t('添加按钮')}
                    </Button>
                  </div>
                  {(previewPlugin?.actions ?? []).map((action, index) => (
                    <div className="scheduled-field-row" key={`${action.id}-${index}`}>
                      <label className="scheduled-field">
                        <span className="scheduled-label">{t('动作标识')}</span>
                        <input
                          type="text"
                          value={action.id}
                          onChange={(event) => mutatePlugin(prev => ({
                            ...prev,
                            actions: prev.actions.map((item, i) => (i === index ? { ...item, id: event.currentTarget.value } : item)),
                          }))}
                        />
                      </label>
                      <label className="scheduled-field">
                        <span className="scheduled-label">{t('按钮文字')}</span>
                        <input
                          type="text"
                          value={action.label}
                          onChange={(event) => mutatePlugin(prev => ({
                            ...prev,
                            actions: prev.actions.map((item, i) => (i === index ? { ...item, label: event.currentTarget.value } : item)),
                          }))}
                        />
                      </label>
                      <label className="scheduled-field">
                        <span className="scheduled-label">{t('按钮样式')}</span>
                        <select
                          value={action.variant}
                          onChange={(event) => mutatePlugin(prev => ({
                            ...prev,
                            actions: prev.actions.map((item, i) => (i === index
                              ? { ...item, variant: event.currentTarget.value as TaskPlugin['actions'][number]['variant'] }
                              : item)),
                          }))}
                        >
                          <option value="default">{t('主按钮')}</option>
                          <option value="outline">{t('普通按钮')}</option>
                          <option value="destructive">{t('警示按钮')}</option>
                        </select>
                      </label>
                      <Button
                        variant="ghost"
                        size="xs"
                        className="scheduled-danger"
                        onClick={() => mutatePlugin(prev => ({ ...prev, actions: prev.actions.filter((_, i) => i !== index) }))}
                      >
                        {t('删除')}
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="scheduled-script-side">
              <div className="scheduled-script-visual-head">
                <span className="scheduled-label">{t('实时预览与沙箱试跑')}</span>
                {previewSupported && onPreview && !isEdit ? (
                  <Button
                    variant="outline"
                    size="sm"
                    loading={previewBusy === '__schedule__'}
                    disabled={busy || Boolean(previewBusy) || !script.trim()}
                    onClick={() => void runPreview(null)}
                  >
                    {t('试跑定时入口')}
                  </Button>
                ) : null}
              </div>
              {manifest && previewPlugin ? (
                <TaskDynamicForm
                  manifest={manifest}
                  values={previewValues}
                  outcome={previewOutcome}
                  busyActionId={previewBusy}
                  onChange={(key, value) => setPreviewValues(prev => ({ ...prev, [key]: value }))}
                  onTriggerAction={previewSupported && onPreview && !isEdit
                    ? (action) => runPreview(action.id)
                    : undefined}
                  disabled={busy}
                />
              ) : (
                <span className="scheduled-meta">{t('输入脚本后将在此显示真实组件预览')}</span>
              )}
              {previewLogs ? (
                <pre className="scheduled-script-logs" aria-label={t('试跑日志')}>{previewLogs}</pre>
              ) : null}
              {previewSupported ? (
                <p className="scheduled-hint">
                  {t('试跑在沙箱中运行：不发起网络请求，不发送通知或验证码，存储仅用于本次试跑。')}
                </p>
              ) : (
                <p className="scheduled-hint" data-testid="scheduled-preview-unsupported">
                  {previewReason || t('AIGX 不试跑未审批脚本；请保存为停用草稿并经插件中心审批启用后再运行任务。')}
                </p>
              )}
            </div>
          </div>

          <p className="scheduled-hint">
            {t('草稿只保存脚本头部与脚本体，不含任务参数、密钥或运行结果；未经插件中心审批的脚本不会运行。')}
          </p>
        </div>
      ) : null}
    </Modal>
  );
}
