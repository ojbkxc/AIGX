import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, EyeOff, FileJson, Upload } from 'lucide-react';
import Button from '../../../components/ui/Button';
import { createProviderAccount, discoverLoginMethods, importCredential, startLogin, updateAccountLabel } from '../api';
import { isLoginMethod, type Account, type PreEnrollment } from '../types';
import type { PluginSourceMatch } from '../../../api/pluginPreview';
import {
  builtinConfigOf, MAX_NAME_LENGTH, type BuiltinAddMethod, type BuiltinField, type BuiltinProviderConfig,
} from './builtinFormConfigs';
import { parseCredentialFileText, type ParsedCredentialFile } from './builtinFileImport';
import {
  buildExpandedFields, executeBuiltinSubmission, FIELD_ERROR_KEYS, validateBuiltinValues, validateProxyDraft,
  type BuiltinSubmitOutcome, type BuiltinSubmitPayload,
} from './builtinSubmit';
import AddWizardExtras, { defaultExtrasValue } from './AddWizardExtras';
import type { AddWizardExtrasProps } from './AddWizardExtras';
import './addwizard.css';

export type BuiltinProviderFormProps = {
  /** 内置配置表 provider id 或插件 provider id（如 `codearts` / `agent2api-wasm-codearts` / `deepseek`）。 */
  providerId: string;
  /** 实际绑定的已安装插件 provider id（默认等于 `providerId`）。 */
  pluginProviderId?: string;
  lock?: PluginSourceMatch;
  preEnrollment?: PreEnrollment;
  tenant?: string;
  /** 提交前展示在表单内的补充说明（例如来源已选定）。 */
  disabled?: boolean;
  /** 外部接管提交：传了则由上层调接口，本组件只负责校验与组装 payload。 */
  onSubmit?: (payload: BuiltinSubmitPayload) => void | Promise<void>;
  /** 组件默认提交完成回调（未传 onSubmit 时走 api.ts 真实链路）。 */
  onDone?: (outcome: BuiltinSubmitOutcome) => void;
  /** 需要用户继续授权（OAuth challenge 或字段需补充）时回调。 */
  onContinueLogin?: (account: Account, notice?: string) => void;
  proxySlot?: React.ReactNode;
  renderProxyForm?: AddWizardExtrasProps['renderProxyForm'];
};

const defaultValuesFor = (fields: readonly BuiltinField[]): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const f of fields) if (f.defaultValue !== undefined) out[f.key] = f.defaultValue;
  return out;
};

async function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsText(file);
  });
}

function maskSecret(value: string): string {
  const v = value.trim();
  if (v.length <= 8) return '••••••';
  return `${v.slice(0, 4)}…${v.slice(-4)}（共 ${v.length} 字符）`;
}

/**
 * 内置 provider 数据驱动添加表单：
 * - 按配置渲染方式 chips（网页登录 / 粘贴凭证 / 导入凭证文件 / 访客模式 / 短信等）；
 * - 支持密码显隐、必填星号、placeholder、textarea / select / 多行文本、字段提示；
 * - 文件导入读取本地 JSON / Cookie 文本并按后端 manual import 契约整理字段；
 * - 底部备注名（maxLength 100）/ User-Agent / 代理 / 浏览器打开方式，提交 loading 防重复。
 */
export default function BuiltinProviderForm({
  providerId, pluginProviderId, lock, preEnrollment, tenant, disabled,
  onSubmit, onDone, onContinueLogin, proxySlot, renderProxyForm,
}: BuiltinProviderFormProps) {
  const { t, i18n } = useTranslation();
  const formId = useId();
  const config: BuiltinProviderConfig | undefined = useMemo(() => builtinConfigOf(providerId), [providerId]);
  const [methodId, setMethodId] = useState<string>('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [showSecret, setShowSecret] = useState<Record<string, boolean>>({});
  const [extras, setExtras] = useState(defaultExtrasValue);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const [fileParsed, setFileParsed] = useState<ParsedCredentialFile | null>(null);
  const [fileName, setFileName] = useState('');
  const [fileError, setFileError] = useState('');
  const [fileReading, setFileReading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);

  const currentMethod: BuiltinAddMethod | undefined = useMemo(() => {
    if (!config) return undefined;
    return config.methods.find(m => m.id === methodId) ?? config.methods[0];
  }, [config, methodId]);

  useEffect(() => {
    if (!config) return;
    setMethodId(config.methods[0]?.id ?? '');
    setValues(defaultValuesFor(config.fields));
    setExtras(defaultExtrasValue());
    setFieldErrors({});
    setError('');
    setNotice('');
    setFileParsed(null);
    setFileName('');
    setFileError('');
  }, [config]);

  // 切换方式时清空文件状态与错误，避免把上一个文件带进新方式
  const switchMethod = (id: string) => {
    if (inFlight.current) return;
    setMethodId(id);
    setFieldErrors({});
    setError('');
    setNotice('');
    setFileParsed(null);
    setFileName('');
    setFileError('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  if (!config || !currentMethod) {
    return <p role="status">{t('该提供商暂无内置表单配置，请使用插件声明的登录方式。')}</p>;
  }

  const formFields = currentMethod.fields ?? [];
  const isManualLike = currentMethod.id === 'manual' || currentMethod.id === 'file';

  const onPickFile = async (file: File | undefined) => {
    if (!file) return;
    setFileReading(true);
    setFileError('');
    setFileParsed(null);
    setError('');
    setNotice('');
    setFileName(file.name);
    try {
      const text = await readFileText(file);
      const result = parseCredentialFileText(config.provider, text);
      if (!result.ok) {
        setFileError(t(result.error));
      } else {
        setFileParsed(result.value);
        // 同时回填到表单字段（切到手动微调时可直接看到非敏感字段；敏感字段仅摘要展示）
        setValues(current => ({ ...current, ...result.value.fields }));
      }
    } catch {
      setFileError(t('读取文件失败，请重试'));
    } finally {
      setFileReading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const validate = (): boolean => {
    const nextErrors = isManualLike
      ? validateBuiltinValues(formFields, values, config.manualAnyOf)
      : {};
    setFieldErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return false;
    if (currentMethod.id === 'file' && !fileParsed) {
      setFileError(t('请先选择一个能解析出凭证的文件'));
      return false;
    }
    if (extras.name.length > MAX_NAME_LENGTH) {
      setError(t('备注名不能超过 {{max}} 个字符', { max: MAX_NAME_LENGTH }));
      return false;
    }
    const proxyError = validateProxyDraft(extras.proxy);
    if (proxyError) {
      setError(t(proxyError));
      return false;
    }
    return true;
  };

  const submit = async () => {
    if (inFlight.current || disabled) return;
    setError('');
    setNotice('');
    if (!validate()) return;
    inFlight.current = true;
    setPending(true);
    try {
      const expanded = isManualLike ? buildExpandedFields(formFields, values) : {};
      const mergedFields: Record<string, string> = {
        ...expanded,
        ...(extras.name.trim() ? { name: extras.name.trim().slice(0, MAX_NAME_LENGTH) } : {}),
      };
      const payload: BuiltinSubmitPayload = {
        kind: 'builtin',
        configProvider: config.provider,
        provider: (pluginProviderId ?? providerId).trim() || config.provider,
        methodId: currentMethod.id,
        fields: mergedFields,
        ...(fileParsed && currentMethod.id === 'file' ? { fileFields: fileParsed.fields, fileName } : {}),
        name: extras.name.trim(),
        userAgent: extras.userAgent.trim(),
        proxy: extras.proxy,
        browserMode: extras.browserMode,
        ...(lock ? { lock } : {}),
        ...(preEnrollment ? { preEnrollment } : {}),
        ...(tenant !== undefined ? { tenant } : {}),
      };
      if (onSubmit) {
        await onSubmit(payload);
        setNotice(t('提交完成'));
        return;
      }
      if (!lock) {
        setError(t('缺少已安装插件的原包来源，无法创建账号'));
        return;
      }
      const outcome = await executeBuiltinSubmission({
        createAccount: input => createProviderAccount(new AbortController().signal, input),
        updateLabel: (acct, label) => updateAccountLabel(new AbortController().signal, acct, label),
        discoverMethods: (id, locale) => discoverLoginMethods(new AbortController().signal, id, locale),
        importCredential: (acct, source) => importCredential(new AbortController().signal, acct, source),
        startLogin: (acct, options) => startLogin(new AbortController().signal, acct, options),
        isLoginMethod,
        locale: i18n?.language || 'zh-CN',
      }, payload, currentMethod);
      setNotice([...outcome.notes, outcome.status === 'imported' || outcome.status === 'authorized'
        ? t('凭据已提交并保存到服务端')
        : t('账号已创建，尚未完成授权登录。')].join(' '));
      onDone?.(outcome);
      if (outcome.status !== 'imported' && outcome.status !== 'authorized') {
        onContinueLogin?.(outcome.account, outcome.notes.join(' '));
      }
    } catch {
      setError(t('添加失败，请核对凭证与插件状态后重试。'));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  const isBrowserFlow = !isManualLike && currentMethod.loginKind !== 'desktop';
  const submitLabel = currentMethod.id === 'manual'
    ? t('开始添加 / 登录')
    : currentMethod.id === 'file'
      ? t('导入凭证并添加')
      : currentMethod.button
        ? t(currentMethod.button)
        : t('开始添加 / 登录');

  return (
    <section className="pa-wiz-builtin" aria-label={t('内置添加表单')} data-provider={config.provider}>
      <div className="pa-wiz-method-bar" role="group" aria-label={t('添加方式')}>
        {config.methods.map(m => (
          <button
            key={m.id} type="button"
            className={`pa-segment pa-wiz-method-chip${currentMethod.id === m.id ? ' pa-wiz-method-chip-active' : ''}`}
            aria-pressed={currentMethod.id === m.id}
            disabled={disabled || pending}
            onClick={() => switchMethod(m.id)}
          >
            {t(m.label)}
          </button>
        ))}
      </div>

      {currentMethod.hint && <p className="pa-wiz-note">{t(currentMethod.hint)}</p>}
      {config.manualNote && isManualLike && currentMethod.hint !== config.manualNote && (
        <p className="pa-wiz-note">{t(config.manualNote)}</p>
      )}

      {isManualLike && (
        <div className="pa-wiz-fields">
          {currentMethod.id === 'file' && (
            <div className="pa-wiz-file-block">
              <label className="pa-wiz-file-drop" htmlFor={`${formId}-file`}>
                <Upload size={16} aria-hidden />
                <span>{fileName ? fileName : t('点击选择凭证文件')}</span>
              </label>
              <input
                ref={fileInputRef}
                id={`${formId}-file`}
                type="file"
                className="pa-wiz-file-input"
                accept={currentMethod.accept ?? '.json,application/json'}
                aria-label={t('选择凭证文件')}
                disabled={disabled || pending || fileReading}
                onChange={e => void onPickFile(e.target.files?.[0])}
              />
              {fileReading && <p role="status" className="pa-wiz-hint">{t('正在读取文件…')}</p>}
              {fileError && <p role="alert" className="pa-wiz-error">{fileError}</p>}
              {fileParsed && (
                <div className="pa-wiz-file-summary" data-testid="parsed-file-summary">
                  <p>
                    <FileJson size={14} aria-hidden /> {fileName} · {t('已解析：{{format}}（{{count}} 个字段）', { format: t(fileParsed.formatLabel), count: fileParsed.keys.length })}
                  </p>
                  <ul>
                    {Object.entries(fileParsed.fields).map(([k, v]) => (
                      <li key={k}><code>{k}</code>：{maskSecret(v)}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {formFields.map(f => {
            const value = values[f.key] ?? '';
            const code = fieldErrors[f.key];
            const errorText = code
              ? t(FIELD_ERROR_KEYS[code as keyof typeof FIELD_ERROR_KEYS] ?? FIELD_ERROR_KEYS.required, {
                label: t(f.label), max: f.maxLength ?? 0,
              })
              : undefined;
            const inputId = `${formId}-${f.key}`;
            const secretVisible = Boolean(showSecret[f.key]);
            return (
              <div key={f.key} className="pa-wiz-field">
                <label htmlFor={inputId} className="pa-wiz-label">
                  {t(f.label)}
                  {!f.optional && f.required && <span className="pa-wiz-required" aria-label={t('必填')}> *</span>}
                </label>
                {f.type === 'select' ? (
                  <select
                    id={inputId} className="pa-input" value={value} disabled={disabled || pending}
                    aria-label={t(f.label)}
                    required={f.required} aria-invalid={Boolean(errorText)}
                    onChange={e => setValues(current => ({ ...current, [f.key]: e.target.value }))}
                  >
                    {(f.optional || !value) && <option value="">{t('请选择')}</option>}
                    {(f.options ?? []).map(option => (
                      <option key={option.value} value={option.value}>{t(option.label)}</option>
                    ))}
                  </select>
                ) : f.type === 'textarea' ? (
                  <div className="pa-wiz-secret-wrap">
                    <textarea
                      id={inputId} className="pa-input" rows={f.rows ?? 3}
                      aria-label={t(f.label)}
                      placeholder={f.placeholder ? t(f.placeholder) : undefined}
                      value={value} disabled={disabled || pending} spellCheck={false}
                      maxLength={f.maxLength}
                      required={f.required} aria-invalid={Boolean(errorText)}
                      onChange={e => setValues(current => ({ ...current, [f.key]: e.target.value }))}
                    />
                    {f.secret && (
                      <button
                        type="button" className="pa-wiz-eye" disabled={disabled || pending}
                        aria-label={secretVisible ? t('隐藏凭证') : t('显示凭证')}
                        onClick={() => setShowSecret(current => ({ ...current, [f.key]: !current[f.key] }))}
                      >
                        {secretVisible ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="pa-wiz-secret-wrap">
                    <input
                      id={inputId}
                      type={f.secret && !secretVisible ? 'password' : 'text'}
                      className="pa-input"
                      aria-label={t(f.label)}
                      placeholder={f.placeholder ? t(f.placeholder) : undefined}
                      value={value} disabled={disabled || pending}
                      autoComplete="off" spellCheck={false}
                      maxLength={f.maxLength}
                      required={f.required} aria-invalid={Boolean(errorText)}
                      onChange={e => setValues(current => ({ ...current, [f.key]: e.target.value }))}
                    />
                    {f.secret && (
                      <button
                        type="button" className="pa-wiz-eye" disabled={disabled || pending}
                        aria-label={secretVisible ? t('隐藏凭证') : t('显示凭证')}
                        onClick={() => setShowSecret(current => ({ ...current, [f.key]: !current[f.key] }))}
                      >
                        {secretVisible ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
                      </button>
                    )}
                  </div>
                )}
                {errorText
                  ? <p className="pa-wiz-error" role="alert">{t(errorText)}</p>
                  : f.hint ? <small className="pa-wiz-hint">{t(f.hint)}</small> : null}
              </div>
            );
          })}
          {fieldErrors.__anyOf__ && (
            <p role="alert" className="pa-wiz-error">
              {t(FIELD_ERROR_KEYS.anyOf, { keys: (config.manualAnyOf ?? []).join(' / ') })}
            </p>
          )}
          {isManualLike && currentMethod.loginKind === 'file-import' && (
            <p className="pa-wiz-hint">{t('文件在前端解析后按字段提交给插件的凭据导入接口（服务端不接收文件上传）。')}</p>
          )}
        </div>
      )}

      {currentMethod.id === 'guest' && (
        <p className="pa-wiz-note" role="note">
          {t('访客模式无需填写凭证，提交后将创建账号并尝试按插件声明发起访客/登录流程。')}
        </p>
      )}
      {isBrowserFlow && (
        <p className="pa-wiz-hint">
          {t('提交后会先创建账号，再调用该插件声明的网页/OAuth 登录方式；如果插件声明了额外的必填字段，会转入下方授权面板继续填写。')}
        </p>
      )}

      <AddWizardExtras
        value={extras} onChange={setExtras} disabled={disabled || pending}
        showBrowserMode={isBrowserFlow || currentMethod.loginKind === 'desktop'}
        proxySlot={proxySlot} renderProxyForm={renderProxyForm}
      />

      {notice && <p role="status" className="pa-wiz-notice">{notice}</p>}
      {error && <p role="alert" className="pa-wiz-error">{error}</p>}

      <div className="pa-wiz-actions">
        <Button onClick={() => void submit()} loading={pending} disabled={disabled || fileReading}>
          {submitLabel}
        </Button>
      </div>
    </section>
  );
}
