import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { TaskPlugin } from '../../api/taskPlugins';
import { Badge, Button, Modal } from '../../components/ui';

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
  onChangeScript: (script: string) => void;
  onPickFile: (file: File) => void;
  onSave: () => void;
  onClose: () => void;
};

/**
 * 单文件任务脚本导入/编辑弹窗（只保存为停用草稿）。
 *
 * - 实时调用 `/api/task-plugins/parse` 校验头部声明并预览归一化结果；
 * - 保存走 `POST /api/task-plugins/import` 或 `PUT /api/task-plugins/:id`（带 expectedRevision）；
 * - 不上传、不读取、不提交任务参数或密钥，草稿不安装、不审批、不运行。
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
}: ScheduledScriptDialogProps): JSX.Element {
  const { t } = useTranslation();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isEdit = editor?.mode === 'edit';
  const busy = saving || parsing;

  return (
    <Modal
      open={editor !== null}
      onClose={() => { if (!saving) onClose(); }}
      title={isEdit ? t('编辑任务脚本草稿') : t('导入任务脚本')}
      size="lg"
      disabledClose={saving}
      footer={(
        <div className="scheduled-dialog-footer">
          <span className="scheduled-meta">
            {isEdit ? t('保存会更新当前版本的脚本并递增草稿修订号') : t('导入只生成停用草稿，不安装、不审批、不运行')}
          </span>
          <span className="scheduled-footer-spacer" />
          <Button variant="outline" disabled={saving} onClick={onClose}>{t('关闭')}</Button>
          <Button
            loading={saving}
            disabled={busy || !editor || !editor.script.trim() || Boolean(parseError)}
            onClick={onSave}
          >
            {t('保存为停用草稿')}
          </Button>
        </div>
      )}
    >
      {editor ? (
        <div className="scheduled-script-dialog">
          <div className="scheduled-script-toolbar">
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
            <Button
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => fileInputRef.current?.click()}
            >
              {t('读取本地脚本文件')}
            </Button>
            <span className="scheduled-meta">
              {isEdit && editor.id ? t('草稿标识：{{id}}', { id: editor.id }) : t('仅支持单文件脚本，不支持 ZIP 任务插件包')}
            </span>
          </div>

          <textarea
            className="scheduled-script-area"
            aria-label={t('任务脚本')}
            spellCheck={false}
            value={editor.script}
            placeholder={t('粘贴或读取单文件任务脚本（/* @agent2api-task-plugin ... */）')}
            onChange={(event) => onChangeScript(event.currentTarget.value)}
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
              </div>
            ) : (
              <span className="scheduled-meta">{t('输入脚本后将实时校验头部声明')}</span>
            )}
          </div>

          <p className="scheduled-hint">
            {t('草稿只保存脚本头部与脚本体，不含任务参数、密钥或运行结果；未经插件中心审批的脚本不会运行。')}
          </p>
        </div>
      ) : null}
    </Modal>
  );
}
