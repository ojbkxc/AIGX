import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, EyeOff, FileJson, Upload } from 'lucide-react';
import Button from '../../../components/ui/Button';
import * as accountApi from '../api';
import { createProviderAccount, discoverLoginMethods, importCredential, startLogin, updateAccountLabel } from '../api';
import { isLoginMethod, type Account, type LoginMethodInfo, type LoginDiagnostic, type PreEnrollment } from '../types';
import type { PluginSourceMatch } from '../../../api/pluginPreview';
import LoginDiagnosticView from '../login/LoginDiagnosticView';
import {
  builtinConfigOf, MAX_NAME_LENGTH, type BuiltinAddMethod, type BuiltinField, type BuiltinProviderConfig,
} from './builtinFormConfigs';
import {
  detectWorkbuddyEdition, isZsbSealedBundleText, parseCredentialBatchText, parseCredentialFileText,
  type ParsedCredentialFile,
} from './builtinFileImport';
import {
  buildExpandedFields, executeBuiltinSubmission, isBuiltinMethodMatchedMethod, FIELD_ERROR_KEYS, validateBuiltinValues, validateProxyDraft,
  type BuiltinSubmitOutcome, type BuiltinSubmitPayload,
} from './builtinSubmit';
import AddWizardExtras, { defaultExtrasValue } from './AddWizardExtras';
import type { AddWizardExtrasProps } from './AddWizardExtras';
import CredentialBatchDropzone, { type BatchFileItem, type BatchFileRunResult } from './CredentialBatchDropzone';
import ZcodeSwitchImportPanel from './ZcodeSwitchImportPanel';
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
  declaredMethods?: LoginMethodInfo[];
  onRetryDiscovery?: () => void;
  /** 外部接管提交：传了则由上层调接口，本组件只负责校验与组装 payload。 */
  onSubmit?: (payload: BuiltinSubmitPayload) => void | Promise<void>;
  /** 组件默认提交完成回调（未传 onSubmit 时走 api.ts 真实链路）。 */
  onDone?: (outcome: BuiltinSubmitOutcome) => void;
  /** 需要用户继续授权（OAuth challenge 或字段需补充）时回调。 */
  onContinueLogin?: (account: Account, notice?: string) => void;
  /** 同步外层备注名/分组（避免第二步重复输入）。 */
  externalLabel?: string;
  externalGroup?: string;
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

async function readFileBase64(file: File): Promise<string> {
  const buffer = typeof file.arrayBuffer === 'function'
    ? await file.arrayBuffer()
    : await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
      reader.readAsArrayBuffer(file);
    });
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function maskSecret(value: string): string {
  const v = value.trim();
  if (v.length <= 8) return '••••••';
  return `${v.slice(0, 4)}…${v.slice(-4)}（共 ${v.length} 字符）`;
}

const DEEPSEEK_TOKEN_KEYS = new Set(['userToken', 'token', 'accessToken', 'apiKey']);

/**
 * 内置 provider 数据驱动添加表单：
 * - 按配置渲染方式 chips（网页登录 / 粘贴凭证 / 导入凭证文件 / 访客模式 / 短信 / 桌面端 / zcode-switch）；
 * - 支持密码显隐（含 textarea 遮罩）、必填星号、placeholder、textarea / select / 多行文本、字段提示；
 * - 文件导入支持单文件 JSON/Cookie/二进制 base64/.zsb 加密包，以及多文件/多账号批量导入；
 * - 底部备注名（maxLength 100）/ User-Agent / 代理 / 浏览器打开方式，提交 loading 防重复。
 */
export default function BuiltinProviderForm({
  providerId, pluginProviderId, lock, preEnrollment, tenant, disabled, declaredMethods, onRetryDiscovery,
  onSubmit, onDone, onContinueLogin, externalLabel, externalGroup, proxySlot, renderProxyForm,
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
  const [diagnostic, setDiagnostic] = useState<LoginDiagnostic | null>(null);
  const [pending, setPending] = useState(false);
  const [fileParsed, setFileParsed] = useState<ParsedCredentialFile | null>(null);
  const [fileRawText, setFileRawText] = useState('');
  const [fileBase64, setFileBase64] = useState('');
  const [isZsb, setIsZsb] = useState(false);
  const [bundlePassword, setBundlePassword] = useState('');
  const [edition, setEdition] = useState<'cn' | 'intl'>('cn');
  const [detectedEdition, setDetectedEdition] = useState<'cn' | 'intl' | null>(null);
  const [fileName, setFileName] = useState('');
  const [fileError, setFileError] = useState('');
  const [fileReading, setFileReading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);

  const isWorkbuddy = config?.provider === 'workbuddy';
  const isDeepseekWeb = config?.provider === 'deepseek-web';
  const isZcode = config?.provider === 'zcode' || config?.provider === 'zcode-intl';

  const currentMethod: BuiltinAddMethod | undefined = useMemo(() => {
    if (!config) return undefined;
    if (isZcode && methodId === 'zcode-switch') return config.methods[0];
    return config.methods.find(m => m.id === methodId) ?? config.methods[0];
  }, [config, isZcode, methodId]);

  const [methodChoice, setMethodChoice] = useState('');
  const methodKey = (m: LoginMethodInfo) => JSON.stringify([providerId, methodId, m.method_index, m.kind, m.label]);
  const needsDeclaration = currentMethod && (['web', 'oauth', 'sms', 'manual-import'].includes(currentMethod.loginKind)
    || (currentMethod.loginKind === 'file-import' && !fileBase64 && !isZsb));
  const compatible = needsDeclaration ? declaredMethods?.filter(m => isBuiltinMethodMatchedMethod(m, currentMethod)) : undefined;
  const selectedMethod = compatible?.length === 1 ? compatible[0] : compatible?.find(m => methodKey(m) === methodChoice);
  const needsChoice = compatible !== undefined && !selectedMethod;

  useEffect(() => {
    if (!config) return;
    setMethodId(config.methods[0]?.id ?? '');
    setValues(defaultValuesFor(config.fields));
    setExtras(defaultExtrasValue());
    setFieldErrors({});
    setError('');
    setNotice('');
    setDiagnostic(null);
    setFileParsed(null);
    setFileRawText('');
    setFileBase64('');
    setIsZsb(false);
    setBundlePassword('');
    setDetectedEdition(null);
    setFileName('');
    setFileError('');
  }, [config]);

  // 同步外部 Step 2 备注名（若表单内尚未手改）
  useEffect(() => {
    if (externalLabel !== undefined && externalLabel !== '') {
      setExtras(cur => (cur.name ? cur : { ...cur, name: externalLabel }));
    }
  }, [externalLabel]);

  // 切换方式时清空文件状态与错误，避免把上一个文件带进新方式
  const switchMethod = (id: string) => {
    if (inFlight.current) return;
    setMethodId(id);
    setFieldErrors({});
    setError('');
    setNotice('');
    setDiagnostic(null);
    setFileParsed(null);
    setFileRawText('');
    setFileBase64('');
    setIsZsb(false);
    setBundlePassword('');
    setDetectedEdition(null);
    setFileName('');
    setFileError('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  if (!config || !currentMethod) {
    return <p role="status">{t('该提供商暂无内置表单配置，请使用插件声明的登录方式。')}</p>;
  }

  const isZcodeSwitchMode = isZcode && methodId === 'zcode-switch';
  const formFields = currentMethod.fields ?? [];
  const isManualLike = !isZcodeSwitchMode && (currentMethod.id === 'manual' || currentMethod.id === 'file');

  const onPickFile = async (file: File | undefined) => {
    if (!file) return;
    setFileReading(true);
    setFileError('');
    setFileParsed(null);
    setFileRawText('');
    setFileBase64('');
    setIsZsb(false);
    setDetectedEdition(null);
    setError('');
    setNotice('');
    setDiagnostic(null);
    setFileName(file.name);
    try {
      const treatAsBinary = Boolean(currentMethod.binary)
        || (!/\.(json|txt|info|zsb|pem|key|pub|csv)$/i.test(file.name) && file.name.toLowerCase() === 'cookies');
      if (treatAsBinary) {
        const b64 = await readFileBase64(file);
        setFileBase64(b64);
        setFileParsed({ fields: {}, keys: ['auth_file_b64'], formatLabel: '二进制凭证文件' });
        return;
      }
      const text = await readFileText(file);
      if (isWorkbuddy) {
        const detected = detectWorkbuddyEdition(file.name, text);
        if (detected) {
          setDetectedEdition(detected);
          setEdition(detected);
        }
      }
      if (file.name.toLowerCase().endsWith('.zsb') || isZsbSealedBundleText(text)) {
        setIsZsb(true);
        setFileRawText(text);
        setFileParsed({ fields: {}, keys: ['bundle'], formatLabel: '加密导出包 (.zsb)' });
        return;
      }
      const result = parseCredentialFileText(config.provider, text);
      if (!result.ok) {
        setFileError(t(result.error));
      } else {
        setFileParsed(result.value);
        setFileRawText(text);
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

  const runBatchFiles = async (
    items: BatchFileItem[],
    password: string,
    onProgress: (current: number, total: number) => void,
  ): Promise<{ results: BatchFileRunResult[] }> => {
    const results: BatchFileRunResult[] = [];
    const targetProvider = (pluginProviderId ?? providerId).trim() || config.provider;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      onProgress(i + 1, items.length);
      try {
        if (item.isBinary) {
          if (!lock) throw new Error(t('缺少已安装插件的原包来源，无法创建账号'));
          const b64 = await readFileBase64(item.file);
          const acct = await createProviderAccount(new AbortController().signal, {
            provider: targetProvider, lock, preEnrollment, tenant: tenant ?? '',
          });
          await importCredential(new AbortController().signal, acct, {
            source: 'file_base64', authFileB64: b64, authFileName: item.name,
          });
          results.push({ name: item.name, ok: true, added: 1 });
          continue;
        }
        const text = await readFileText(item.file);
        const batchParsed = parseCredentialBatchText(config.provider, text);
        if (batchParsed.sealedBundle || item.isZsb) {
          let batchFn: typeof accountApi.batchImportCredentialBundle | undefined;
          try {
            const candidate = accountApi.batchImportCredentialBundle;
            if (typeof candidate === 'function') batchFn = candidate;
          } catch {
            batchFn = undefined;
          }
          if (!batchFn) {
            throw new Error(t('当前环境暂不支持 .zsb 加密包批量导入'));
          }
          const summary = await batchFn(new AbortController().signal, {
            provider: targetProvider,
            content: text,
            bundlePassword: password,
            ...(externalGroup?.trim() ? { group: externalGroup.trim() } : {}),
            ...(extras.name.trim() ? { labelPrefix: extras.name.trim() } : {}),
          });
          results.push({
            name: item.name,
            ok: summary.failed === 0,
            added: summary.added,
            skipped: summary.skipped,
            otherSkipped: summary.other_provider_skipped,
            error: summary.errors?.[0]?.error,
          });
          continue;
        }
        if (batchParsed.items.length === 0) {
          results.push({
            name: item.name,
            ok: false,
            error: batchParsed.errors[0] ?? t('未能从文件中解析出可用凭证'),
            otherSkipped: batchParsed.otherProviderSkipped,
          });
          continue;
        }
        // This branch creates an account per parsed row. Check the declared
        // method before the first write, just like the single-item form.
        if (declaredMethods && !selectedMethod) {
          results.push({name:item.name, ok:false, error:t('无法确认此账号的登录方式，未开始授权。')});
          continue;
        }
        let added = 0;
        let failedCount = 0;
        let firstErr = '';
        for (const rec of batchParsed.items) {
          try {
            if (!lock) throw new Error(t('缺少已安装插件的原包来源，无法创建账号'));
            const payload: BuiltinSubmitPayload = {
              kind: 'builtin',
              configProvider: config.provider,
              provider: targetProvider,
              methodId: 'file',
              ...(selectedMethod ? { declaredMethod: { method_index: selectedMethod.method_index, kind: selectedMethod.kind, label: selectedMethod.label } } : {}),
              fields: rec.fields,
              fileFields: rec.fields,
              fileName: item.name,
              name: extras.name.trim(),
              userAgent: extras.userAgent.trim(),
              proxy: extras.proxy,
              browserMode: extras.browserMode,
              lock,
              ...(preEnrollment ? { preEnrollment } : {}),
              ...(tenant !== undefined ? { tenant } : {}),
            };
            const outcome = await executeBuiltinSubmission({
              createAccount: input => createProviderAccount(new AbortController().signal, input),
              updateLabel: (acct, label) => updateAccountLabel(new AbortController().signal, acct, label),
              discoverMethods: (id, locale) => discoverLoginMethods(new AbortController().signal, id, locale),
              importCredential: (acct, source) => importCredential(new AbortController().signal, acct, source),
              startLogin: (acct, options) => startLogin(new AbortController().signal, acct, options),
              isLoginMethod,
              locale: (() => {
                const raw = (i18n?.language || 'zh-CN').trim().toLowerCase().replace(/_/g, '-');
                if (raw === 'zh-hant' || raw === 'zh-tw' || raw === 'zh-hk') return 'zh-Hant';
                if (raw.startsWith('zh')) return 'zh-CN';
                if (raw.startsWith('en')) return 'en';
                if (raw.startsWith('ja')) return 'ja';
                if (raw.startsWith('ko')) return 'ko';
                if (raw.startsWith('pt')) return 'pt-BR';
                return 'zh-CN';
              })(),
            }, payload, currentMethod);
            if (outcome.status === 'imported' || outcome.status === 'authorized') added += 1;
            else {
              failedCount += 1;
              firstErr = firstErr || outcome.notes.join(' ') || t('导入未完成');
            }
          } catch (err) {
            failedCount += 1;
            firstErr = firstErr || (err instanceof Error ? err.message : t('导入失败'));
          }
        }
        results.push({
          name: item.name,
          ok: failedCount === 0,
          added,
          otherSkipped: batchParsed.otherProviderSkipped,
          ...(firstErr ? { error: firstErr } : {}),
        });
      } catch (err) {
        results.push({
          name: item.name,
          ok: false,
          error: err instanceof Error ? err.message : t('导入失败'),
        });
      }
    }
    return { results };
  };

  const validate = (): boolean => {
    const nextErrors = isManualLike
      ? validateBuiltinValues(formFields, values, config.manualAnyOf)
      : {};
    if (isDeepseekWeb && isManualLike) {
      for (const f of formFields) {
        if (DEEPSEEK_TOKEN_KEYS.has(f.key)) {
          const val = (values[f.key] ?? '').trim();
          if (val.startsWith('sk-')) {
            setFieldErrors(nextErrors);
            setError(t('检测到 sk- 开头的收费 API Key。DeepSeek 网页版需要填写浏览器中的 userToken，如需接入官方 API 请切换至「API 模板」。'));
            return false;
          }
          if (/[\r\n]/.test(val)) {
            setFieldErrors(nextErrors);
            setError(t('DeepSeek 网页访问令牌不能包含换行符，请只粘贴 userToken 的 value。'));
            return false;
          }
        }
      }
    }
    setFieldErrors(nextErrors);
    if (currentMethod.id === 'file') {
      if (!fileParsed && !fileBase64) {
        setFileError(t('请先选择一个能解析出凭证的文件'));
        return false;
      }
      if (isZsb && !bundlePassword.trim()) {
        setFileError(t('请输入 .zsb 加密包口令'));
        return false;
      }
      // 二进制与加密包不依赖手填字段校验
      if (fileBase64 || isZsb) {
        setFieldErrors({});
      } else if (Object.keys(nextErrors).length > 0) {
        return false;
      }
    } else if (Object.keys(nextErrors).length > 0) {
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
    if (inFlight.current || disabled || needsChoice || isZcodeSwitchMode || currentMethod.disabled) return;
    setError('');
    setNotice('');
    setDiagnostic(null);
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
        ...(selectedMethod ? { declaredMethod: { method_index: selectedMethod.method_index, kind: selectedMethod.kind, label: selectedMethod.label } } : {}),
        fields: mergedFields,
        ...(fileParsed && currentMethod.id === 'file' ? { fileFields: fileParsed.fields, fileName } : {}),
        ...(fileBase64 && currentMethod.id === 'file' ? { authFileB64: fileBase64, binary: true } : {}),
        ...(!fileBase64 && fileRawText && currentMethod.id === 'file'
          ? { authFileContent: fileRawText, ...(isZsb ? { bundlePassword: bundlePassword.trim() } : {}) }
          : {}),
        ...(isWorkbuddy ? { edition } : {}),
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
        locale: (() => {
          const raw = (i18n?.language || 'zh-CN').trim().toLowerCase().replace(/_/g, '-');
          if (raw === 'zh-hant' || raw === 'zh-tw' || raw === 'zh-hk') return 'zh-Hant';
          if (raw.startsWith('zh')) return 'zh-CN';
          if (raw.startsWith('en')) return 'en';
          if (raw.startsWith('ja')) return 'ja';
          if (raw.startsWith('ko')) return 'ko';
          if (raw.startsWith('pt')) return 'pt-BR';
          return 'zh-CN';
        })(),
      }, payload, currentMethod);
      setNotice([...outcome.notes, outcome.status === 'imported' || outcome.status === 'authorized'
        ? t('凭据已提交并保存到服务端')
        : t('账号已创建，尚未完成授权登录。')].join(' '));
      if (outcome.diagnostic) setDiagnostic(outcome.diagnostic);
      onDone?.(outcome);
      if (outcome.status !== 'imported' && outcome.status !== 'authorized') {
        onContinueLogin?.(outcome.account, outcome.notes.join(' '));
      }
    } catch (err) {
      setError(t('添加失败，请核对凭证与插件状态后重试。'));
      setDiagnostic({ stage: currentMethod.id, summary: err instanceof Error ? err.message : undefined });
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  const isBrowserFlow = !isZcodeSwitchMode && !isManualLike && currentMethod.loginKind !== 'desktop';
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
            className={`pa-segment pa-wiz-method-chip${!isZcodeSwitchMode && currentMethod.id === m.id ? ' pa-wiz-method-chip-active' : ''}`}
            aria-pressed={!isZcodeSwitchMode && currentMethod.id === m.id}
            disabled={disabled || pending}
            onClick={() => switchMethod(m.id)}
          >
            {t(m.label)}
          </button>
        ))}
        {isZcode && (
          <button
            type="button"
            className={`pa-segment pa-wiz-method-chip${isZcodeSwitchMode ? ' pa-wiz-method-chip-active' : ''}`}
            aria-pressed={isZcodeSwitchMode}
            disabled={disabled || pending}
            onClick={() => switchMethod('zcode-switch')}
          >
            {t('从 zcode-switch 导入')}
          </button>
        )}
      </div>

      {compatible && compatible.length > 1 && <label className="pa-wiz-field">
        {t('登录方式')}
        <select value={selectedMethod ? methodKey(selectedMethod) : ''} disabled={disabled || pending}
          onChange={event => setMethodChoice(event.target.value)}>
          <option value="">{t('请选择')}</option>
          {compatible.map(m => <option key={m.method_index} value={methodKey(m)}>{m.label} (#{m.method_index})</option>)}
        </select>
      </label>}
      {compatible?.length === 0 && <p role="status">{t('无法确认此账号的登录方式，未开始授权。')}
        {onRetryDiscovery && <Button size="sm" variant="outline" disabled={disabled || pending} onClick={onRetryDiscovery}>{t('重试')}</Button>}
      </p>}

      {isWorkbuddy && (
        <div className="pa-wiz-field" role="group" aria-label={t('WorkBuddy 版本')}>
          <span className="pa-wiz-label">{t('版本选择')}</span>
          <div className="pa-wiz-method-bar">
            <button
              type="button"
              className={`pa-segment${edition === 'cn' ? ' pa-wiz-method-chip-active' : ''}`}
              aria-pressed={edition === 'cn'}
              disabled={disabled || pending}
              onClick={() => setEdition('cn')}
            >
              {t('国内版')}
            </button>
            <button
              type="button"
              className={`pa-segment${edition === 'intl' ? ' pa-wiz-method-chip-active' : ''}`}
              aria-pressed={edition === 'intl'}
              disabled={disabled || pending}
              onClick={() => setEdition('intl')}
            >
              {t('国际版')}
            </button>
          </div>
          {detectedEdition && (
            <small className="pa-wiz-hint">
              {t('已根据凭证文件自动识别为：{{edition}}', {
                edition: detectedEdition === 'intl' ? t('国际版') : t('国内版'),
              })}
            </small>
          )}
        </div>
      )}

      {isDeepseekWeb && currentMethod.id === 'manual' && (
        <details className="pa-wiz-extras">
          <summary className="pa-wiz-extras-summary">{t('如何获取 userToken？')}</summary>
          <div className="pa-wiz-extras-body">
            <p className="pa-wiz-hint">
              {t('登录 chat.deepseek.com 后打开浏览器开发者工具（F12）→ Application → Local Storage → 找到 userToken 字段并复制其 value（请勿粘贴 sk- 开头的收费 API Key）。')}
            </p>
          </div>
        </details>
      )}

      {isZcodeSwitchMode ? (
        <ZcodeSwitchImportPanel
          provider={config.provider === 'zcode-intl' ? 'zcode-intl' : 'zcode'}
          labelPrefix={extras.name.trim() || externalLabel?.trim() || undefined}
          group={externalGroup?.trim() || undefined}
          disabled={disabled || pending}
          onImported={summary => {
            setNotice(t('导入完成：新增 {{added}} · 跳过 {{other}} · 失败 {{failed}}', {
              added: summary.added,
              other: summary.other_provider_skipped,
              failed: summary.failed,
            }));
          }}
        />
      ) : (
        <>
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
                    accept={currentMethod.accept ?? '.json,.zsb,application/json'}
                    aria-label={t('选择凭证文件')}
                    disabled={disabled || pending || fileReading}
                    onChange={e => void onPickFile(e.target.files?.[0])}
                  />
                  {fileReading && <p role="status" className="pa-wiz-hint">{t('正在读取文件…')}</p>}
                  {fileError && <p role="alert" className="pa-wiz-error">{fileError}</p>}
                  {isZsb && (
                    <label className="pa-wiz-field">
                      <span className="pa-wiz-label">{t('.zsb 加密包口令')}</span>
                      <input
                        className="pa-input"
                        type="password"
                        autoComplete="off"
                        value={bundlePassword}
                        disabled={disabled || pending}
                        onChange={e => setBundlePassword(e.target.value)}
                      />
                    </label>
                  )}
                  {fileParsed && (
                    <div className="pa-wiz-file-summary" data-testid="parsed-file-summary">
                      <p>
                        <FileJson size={14} aria-hidden /> {fileName} · {t('已解析：{{format}}（{{count}} 个字段）', { format: t(fileParsed.formatLabel), count: fileParsed.keys.length })}
                      </p>
                      {Object.keys(fileParsed.fields).length > 0 && (
                        <ul>
                          {Object.entries(fileParsed.fields).map(([k, v]) => (
                            <li key={k}><code>{k}</code>：{maskSecret(v)}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                  <details className="pa-wiz-extras">
                    <summary className="pa-wiz-extras-summary">{t('批量导入多文件 / 多账号 JSON / .zsb 加密包')}</summary>
                    <div className="pa-wiz-extras-body">
                      <CredentialBatchDropzone
                        accept={currentMethod.accept}
                        binary={currentMethod.binary}
                        disabled={disabled || pending}
                        onRunBatch={runBatchFiles}
                      />
                    </div>
                  </details>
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
                          id={inputId}
                          className={`pa-input${f.secret && !secretVisible ? ' pa-masked-text' : ''}`}
                          rows={f.rows ?? 3}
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
                <p className="pa-wiz-hint">{t('文本 JSON 在前端解析或直传，二进制/加密文件支持通过服务端安全解析导入。')}</p>
              )}
            </div>
          )}

          {currentMethod.id === 'guest' && (
            <p className="pa-wiz-note" role="note">
              {t('访客模式无需填写凭证，提交后将创建账号并尝试按插件声明发起访客/登录流程。')}
            </p>
          )}
          {currentMethod.id === 'desktop' && (
            <p className="pa-wiz-note" role="note">
              {t('直接读取并导入本机已登录桌面客户端的凭证（需插件支持桌面端导入）。')}
            </p>
          )}
          {isBrowserFlow && (
            <p className="pa-wiz-hint">
              {t('提交后会先创建账号，再调用该插件声明的网页/OAuth 登录方式；如果插件声明了额外的必填字段，会转入下方授权面板继续填写。')}
            </p>
          )}

          <AddWizardExtras
            value={extras} onChange={setExtras} disabled={disabled || pending}
            showBrowserMode={isBrowserFlow}
            proxySlot={proxySlot} renderProxyForm={renderProxyForm}
          />

          {notice && <p role="status" className="pa-wiz-notice">{notice}</p>}
          {diagnostic
            ? <LoginDiagnosticView message={error || diagnostic.summary || t('添加失败，请核对凭证与插件状态后重试。')} diagnostic={diagnostic} />
            : error ? <p role="alert" className="pa-wiz-error">{error}</p> : null}

          <div className="pa-wiz-actions">
            <Button onClick={() => void submit()} loading={pending} disabled={disabled || needsChoice || fileReading || Boolean(currentMethod.disabled)}>
              {submitLabel}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
