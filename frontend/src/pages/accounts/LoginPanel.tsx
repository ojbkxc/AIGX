import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import Select from '../../components/ui/Select';
import type {
  LoginDiagnostic,
  LoginField,
  LoginMethodInfo,
  LoginMethodPrompt,
  LoginPromptValues,
  Session,
} from './types';
import { changePrompt, methodInputs, promptValue, visiblePrompts } from './methodInputs';
import LoginSmsFields, { SmsPreStartForm } from './LoginSmsFields';
import LoginExternalLink from './login/LoginExternalLink';
import LoginManagedStep from './login/LoginManagedStep';
import LoginCaptchaWidget from './login/LoginCaptchaWidget';
import LoginDiagnosticView from './login/LoginDiagnosticView';
import SearchableSelect from './login/SearchableSelect';
import SecretTextarea from './login/SecretTextarea';
import { useDeclaredPrompts } from './login/useDeclaredPrompts';
import './accounts.css';
import QRCode from 'react-qr-code';

export type LoginPanelState =
  | { kind: 'idle' }
  | { kind: 'discovering'; accountId: string }
  | { kind: 'picking'; accountId: string; revision: number; generation: number; methods: LoginMethodInfo[] }
  | { kind: 'legacy'; accountId: string; revision: number; generation: number; reason?: string }
  | { kind: 'error'; accountId: string; message: string; diagnostic?: LoginDiagnostic | null };

export type LoginFilePayload = {
  content?: string;
  base64?: string;
  fileName: string;
  bundlePassword?: string;
};

type LoginStepAction = 'submit' | 'poll' | 'callback' | 'sms_send' | 'sms_verify' | 'sms_change_phone';

function isLongSecretPrompt(prompt: LoginMethodPrompt): boolean {
  if (!prompt.secret) return false;
  const hay = `${prompt.key} ${prompt.label} ${prompt.placeholder}`.toLowerCase();
  return /jwt|cookie|json|pem|private|public|cert|keypair|credential|bundle|token/.test(hay);
}

function isKeyFilePrompt(prompt: LoginMethodPrompt): boolean {
  const hay = `${prompt.key} ${prompt.label} ${prompt.placeholder}`.toLowerCase();
  return /pem|private|public|keypair|cert|\.key|\.pem/.test(hay);
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * 登录方式选择 + 登录挑战面板（AIGX 对齐 A2A v3.7.4 的交互口径）。
 *
 * 安全口径与既有 `PluginProviderAccounts.tsx` 一致：挑战提示只当纯文本渲染，
 * 不执行插件 HTML / 脚本；短信与敏感输入只发送到 AIGX 服务端。
 */
export default function LoginPanel({
  accountId, state, session, disabled, smsReceipt = 0, autoPoll = false, diagnostic = null,
  onStart, onImport, onImportFile, onStartLegacy, onImportLegacyFile, onRefreshPrompts, onStep, onCancel, onClose, onRetryDiscovery,
}: {
  accountId: string;
  state: LoginPanelState;
  session: Session | null;
  disabled: boolean;
  onStart: (
    accountId: string,
    method: LoginMethodInfo,
    inputs: Record<string, string>,
    options?: { mode?: string; noAutoOpen?: boolean; captcha?: Record<string, unknown> },
  ) => void;
  onImport: (accountId: string, method: LoginMethodInfo, inputs: Record<string, string>) => void;
  onImportFile?: (
    accountId: string,
    method: LoginMethodInfo,
    file: LoginFilePayload,
    inputs: Record<string, string>,
  ) => void;
  onStartLegacy?: (accountId: string, mode?: string) => void;
  onImportLegacyFile?: (accountId: string, file: LoginFilePayload) => void;
  onRefreshPrompts?: (
    methodIndex: number,
    inputs: Record<string, string>,
  ) => Promise<LoginMethodPrompt[] | null>;
  onStep: (
    accountId: string,
    action: LoginStepAction,
    values: Record<string, string>,
    callbackUrl?: string,
    captcha?: Record<string, unknown>,
  ) => void;
  onCancel: (accountId: string) => void;
  onClose: () => void;
  onRetryDiscovery?: () => void;
  smsReceipt?: number;
  autoPoll?: boolean;
  diagnostic?: LoginDiagnostic | null;
}) {
  const { t } = useTranslation();
  if (session) {
    return (
      <ChallengeBox
        key={session.challenge.kind === 'sms' ? `${session.id}:${smsReceipt}` : session.id}
        session={session}
        disabled={disabled}
        autoPoll={autoPoll}
        diagnostic={diagnostic}
        onStep={(action, values, captcha) => (
          captcha !== undefined
            ? onStep(accountId, action, values, undefined, captcha)
            : onStep(accountId, action, values)
        )}
        onCallback={url => onStep(accountId, 'callback', {}, url)}
        onCancel={() => onCancel(accountId)}
      />
    );
  }
  if (state.kind === 'idle') return null;
  if (state.kind === 'discovering') return <p role="status" className="pa-login-hint">{t('正在读取登录方式…')}</p>;
  if (state.kind === 'legacy') {
    return (
      <LegacyLoginFallback
        key={accountId + ':' + state.revision + ':' + state.generation}
        accountId={accountId}
        disabled={disabled}
        onStartLegacy={onStartLegacy}
        onImportLegacyFile={onImportLegacyFile}
        onRetryDiscovery={onRetryDiscovery}
        onClose={onClose}
      />
    );
  }
  if (state.kind === 'error') {
    return (
      <section className="pa-login-panel-inner" aria-label={t('登录')}>
        <LoginDiagnosticView message={state.message} diagnostic={state.diagnostic ?? diagnostic} />
        <div className="pa-login-actions">
          {onRetryDiscovery && <Button size="sm" disabled={disabled} onClick={onRetryDiscovery}>{t('重试')}</Button>}
          <Button size="sm" variant="ghost" onClick={onClose}>{t('关闭')}</Button>
        </div>
      </section>
    );
  }
  return (
    <MethodPicker
      key={accountId + ':' + state.revision + ':' + state.generation}
      accountId={accountId}
      methods={state.methods}
      disabled={disabled}
      onStart={onStart}
      onImport={onImport}
      onImportFile={onImportFile}
      onRefreshPrompts={onRefreshPrompts}
      onClose={onClose}
    />
  );
}

function LegacyLoginFallback({
  accountId,
  disabled,
  onStartLegacy,
  onImportLegacyFile,
  onRetryDiscovery,
  onClose,
}: {
  accountId: string;
  disabled: boolean;
  onStartLegacy?: (accountId: string, mode?: string) => void;
  onImportLegacyFile?: (accountId: string, file: LoginFilePayload) => void;
  onRetryDiscovery?: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [pickedFile, setPickedFile] = useState<LoginFilePayload | null>(null);
  const [bundlePassword, setBundlePassword] = useState('');
  const [fileError, setFileError] = useState('');
  const isZsb = !!pickedFile && pickedFile.fileName.toLowerCase().endsWith('.zsb');

  const readFileText = (file: File): Promise<string> => {
    if (typeof file.text === 'function') return file.text();
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error ?? new Error('Read file failed'));
      reader.readAsText(file);
    });
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setFileError('');
    if (file.size > 4 * 1024 * 1024) {
      setFileError(t('文件大小超出限制（最大 {{n}} KB）', { n: 4096 }));
      return;
    }
    const text = await readFileText(file);
    setPickedFile({ content: text, fileName: file.name });
  };

  return (
    <section className="pa-login-panel-inner" aria-label={t('选择登录方式')}>
      <p className="pa-login-hint">{t('该插件未声明动态登录清单，可直接发起网页授权登录或导入凭证文件。')}</p>
      <div className="pa-login-actions">
        {onStartLegacy && (
          <Button size="sm" disabled={disabled} onClick={() => onStartLegacy(accountId)}>
            {t('打开网页登录')}
          </Button>
        )}
      </div>
      {onImportLegacyFile && (
        <div className="pa-field-group">
          <label className="pa-field">
            <span>{t('导入凭证文件（.info / .json / .zsb）')}</span>
            <input
              type="file"
              accept=".info,.json,.zsb,.txt"
              disabled={disabled}
              onChange={event => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                void handleFile(file);
              }}
            />
          </label>
          {pickedFile && <p className="pa-login-hint">{pickedFile.fileName}</p>}
          {isZsb && (
            <label className="pa-field">
              <span>{t('加密包口令')}</span>
              <input
                className="pa-input"
                type="password"
                autoComplete="off"
                value={bundlePassword}
                disabled={disabled}
                onChange={event => setBundlePassword(event.currentTarget.value)}
              />
            </label>
          )}
          {fileError && <p role="alert">{fileError}</p>}
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || !pickedFile || (isZsb && bundlePassword.trim().length === 0)}
            onClick={() => {
              if (!pickedFile) return;
              onImportLegacyFile(accountId, isZsb ? { ...pickedFile, bundlePassword } : pickedFile);
            }}
          >
            {t('导入凭证文件')}
          </Button>
        </div>
      )}
      <div className="pa-login-actions">
        {onRetryDiscovery && (
          <Button size="sm" variant="outline" disabled={disabled} onClick={onRetryDiscovery}>
            {t('重试读取方式')}
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={disabled} onClick={onClose}>{t('关闭')}</Button>
      </div>
    </section>
  );
}

function MethodPicker({
  accountId,
  methods,
  disabled,
  onStart,
  onImport,
  onImportFile,
  onRefreshPrompts,
  onClose,
}: {
  accountId: string;
  methods: LoginMethodInfo[];
  disabled: boolean;
  onStart: (
    accountId: string,
    method: LoginMethodInfo,
    inputs: Record<string, string>,
    options?: { mode?: string; noAutoOpen?: boolean; captcha?: Record<string, unknown> },
  ) => void;
  onImport: (accountId: string, method: LoginMethodInfo, inputs: Record<string, string>) => void;
  onImportFile?: (
    accountId: string,
    method: LoginMethodInfo,
    file: LoginFilePayload,
    inputs: Record<string, string>,
  ) => void;
  onRefreshPrompts?: (
    methodIndex: number,
    inputs: Record<string, string>,
  ) => Promise<LoginMethodPrompt[] | null>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [selectedIndex, setSelectedIndex] = useState(String(methods[0]?.method_index ?? ''));
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const fileRead = useRef({ revision: 0 });
  const [readingFile, setReadingFile] = useState(false);
  const [browserChoice, setBrowserChoice] = useState<'external' | 'embedded'>('external');
  const [noAutoOpen, setNoAutoOpen] = useState(false);
  const [pickedFile, setPickedFile] = useState<LoginFilePayload | null>(null);
  const [bundlePassword, setBundlePassword] = useState('');
  const [fileError, setFileError] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const selectedRaw = methods.find(method => String(method.method_index) === selectedIndex);
  const { selected, blocked, failed, edited, reset, retry } = useDeclaredPrompts(selectedRaw, onRefreshPrompts);

  useEffect(() => {
    setPickedFile(null);
    setReadingFile(false);
    setBundlePassword('');
    setFileError('');
    const guard = fileRead.current;
    return () => { guard.revision++; };
  }, [selectedRaw]);

  if (!selected) return null;
  const prompts = visiblePrompts(selected, inputs);
  const unavailable = selected.unavailable_reason;
  const payload = methodInputs(selected, inputs);
  const unsupported = selected.kind === 'desktop' && !!selected.prompts?.length;

  const clearFile = () => {
    fileRead.current.revision++;
    setPickedFile(null);
    setReadingFile(false);
    setFileError('');
    setBundlePassword('');
  };
  const handleFileSelected = async (file: File | undefined) => {
    if (!file || !selected.file || disabled || unavailable || unsupported) return;
    const ticket = ++fileRead.current.revision;
    const field = selected.file.field;
    setPickedFile(null);
    setBundlePassword('');
    setFileError('');
    setReadingFile(false);
    if (field) setInputs(current => changePrompt(selected, current, field, ''));
    if (file.size > selected.file.max_bytes) {
      setFileError(t('文件大小超出限制（最大 {{n}} KB）', { n: Math.ceil(selected.file.max_bytes / 1024) }));
      return;
    }
    setReadingFile(true);
    try {
      const result: LoginFilePayload = selected.file.binary
        ? { base64: arrayBufferToBase64(await file.arrayBuffer()), fileName: file.name }
        : { content: await file.text(), fileName: file.name };
      if (ticket !== fileRead.current.revision) return;
      setPickedFile(result);
      if (result.content !== undefined && field) {
        const content = result.content;
        setInputs(current => changePrompt(selected, current, field, content));
      }
    } catch {
      if (ticket === fileRead.current.revision) setFileError(t('读取文件失败，请重试'));
    } finally {
      if (ticket === fileRead.current.revision) setReadingFile(false);
    }
  };

  const unavailableInput = blocked || readingFile || !!fileError;
  const submit = () => {
    if (disabled || unavailable || unsupported || unavailableInput) return;
    if (selected.file && pickedFile && onImportFile) {
      const finalFile = pickedFile.fileName.toLowerCase().endsWith('.zsb')
        ? { ...pickedFile, bundlePassword }
        : pickedFile;
      onImportFile(accountId, selected, finalFile, Object.fromEntries(
        prompts.filter(p => Object.prototype.hasOwnProperty.call(inputs, p.key)).map(p => [p.key, inputs[p.key]]),
      ));
      return;
    }
    if (!payload) return;
    reset();
    setInputs({});
    if (selected.kind === 'api' || selected.kind === 'desktop') onImport(accountId, selected, payload);
    else {
      const startOpts: { mode?: string; noAutoOpen?: boolean } = {};
      if (selected.browser_mode === 'choice') startOpts.mode = browserChoice;
      if (noAutoOpen) startOpts.noAutoOpen = true;
      if (Object.keys(startOpts).length > 0) onStart(accountId, selected, payload, startOpts);
      else onStart(accountId, selected, payload);
    }
  };

  const isZsb = !!pickedFile && pickedFile.fileName.toLowerCase().endsWith('.zsb');
  const canSubmitFile = !!(selected.file && pickedFile && onImportFile && (!isZsb || bundlePassword.trim().length > 0));

  return (
    <section className="pa-login-panel-inner" aria-label={t('选择登录方式')}>
      <Select label={t('登录方式')} value={selectedIndex} disabled={disabled}
        onChange={event => { reset(); setInputs({}); setSelectedIndex(event.target.value); }}>
        {methods.map(method => (
          <option key={method.method_index} value={String(method.method_index)}>
            {method.label}{method.unavailable_reason ? ` · ${t('不可用')}` : ''}
          </option>
        ))}
      </Select>
      {selected.dynamic_prompts && !unavailable && blocked && (
        failed ? <div role="alert">{t('无法确认此账号的登录方式，未开始授权。')}
          {onRefreshPrompts && <Button size="sm" variant="outline" disabled={disabled} onClick={retry}>{t('重试读取方式')}</Button>}
        </div> : <p role="status">{t('正在读取该插件支持的登录方式…')}</p>
      )}
      {selected.instructions && <p className="pa-wrap">{selected.instructions}</p>}
      {unavailable && <p role="alert">{unavailable}</p>}
      {unsupported && <p role="alert">{t('无法确认此账号的登录方式，未开始授权。')}</p>}

      {!unavailable && !unsupported && selected.kind === 'oauth' && (
        <div className="pa-oauth-options">
          {selected.browser_mode === 'choice' && (
            <div className="pa-radio-row" role="radiogroup" aria-label={t('授权打开方式')}>
              <label className="pa-checkbox-row">
                <input
                  type="radio"
                  name={`browser-mode-${accountId}`}
                  checked={browserChoice === 'external'}
                  onChange={() => setBrowserChoice('external')}
                />
                <span>{t('外部浏览器授权')}</span>
              </label>
              <label className="pa-checkbox-row">
                <input
                  type="radio"
                  name={`browser-mode-${accountId}`}
                  checked={browserChoice === 'embedded'}
                  onChange={() => setBrowserChoice('embedded')}
                />
                <span>{t('内置窗口授权')}</span>
              </label>
            </div>
          )}
          <LoginExternalLink noAutoOpen={noAutoOpen} onNoAutoOpenChange={setNoAutoOpen} />
        </div>
      )}

      {!unavailable && !unsupported && selected.kind === 'sms' && selected.sms && (
        <SmsPreStartForm
          config={selected.sms}
          disabled={disabled || unavailableInput}
          onSend={(values, captcha) => onStart(accountId, selected, values, { captcha })}
        />
      )}

      {!unavailable && !unsupported && selected.file && (
        <div
          className="pa-file-dropzone"
          onDragOver={event => event.preventDefault()}
          onDrop={event => {
            event.preventDefault();
            void handleFileSelected(event.dataTransfer.files?.[0]);
          }}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept={selected.file.accept}
            hidden
            onChange={event => {
              void handleFileSelected(event.currentTarget.files?.[0]);
              event.currentTarget.value = '';
            }}
          />
          <p className="pa-login-hint">
            {pickedFile
              ? t('已选择文件：{{name}}', { name: pickedFile.fileName })
              : t('拖拽或选择凭证文件（{{accept}}）', { accept: selected.file.accept })}
          </p>
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => fileInputRef.current?.click()}>
            {t('选择文件')}
          </Button>
          {(pickedFile || readingFile || fileError) && (
            <Button size="sm" variant="ghost" disabled={disabled} onClick={() => {
              clearFile();
              const field = selected.file?.field;
              if (field) setInputs(current => changePrompt(selected, current, field, ''));
            }}>{t('取消选择')}</Button>
          )}
          {isZsb && (
            <label className="pa-field">
              <span>{t('.zsb 加密包口令')}</span>
              <input
                className="pa-input"
                type="password"
                autoComplete="off"
                value={bundlePassword}
                disabled={disabled}
                onChange={event => setBundlePassword(event.currentTarget.value)}
              />
            </label>
          )}
          {fileError && <p role="alert" className="pa-login-hint">{fileError}</p>}
        </div>
      )}

      {!unavailable && !unsupported && selected.kind !== 'sms' && prompts.map(prompt => {
        const id = `pa-method-${accountId}-${selected.method_index}-${prompt.key}`;
        const value = promptValue(prompt, inputs);
        const onValueChange = (next: string) => {
          if (selected.file?.field === prompt.key) clearFile();
          const values = changePrompt(selected, inputs, prompt.key, next);
          if (!prompt.secret && edited(values)) {
            // A different public selector may change or remove credential fields.
            // Keep only non-secret selectors; never carry an old credential into the next form.
            clearFile();
            for (const field of prompts) {
              if (field.secret || field.key === selected.file?.field) delete values[field.key];
            }
          }
          setInputs(values);
        };
        return (
          <label key={prompt.key} htmlFor={id} className="pa-field">
            <span>
              {prompt.label}{prompt.optional ? ` · ${t('可选')}` : ''}{prompt.secret ? ` · ${t('敏感输入')}` : ''}
            </span>
            {prompt.options && prompt.options.length > 0 ? (
              prompt.options.length > 8 ? (
                <SearchableSelect
                  id={id}
                  value={value}
                  options={prompt.options}
                  disabled={disabled}
                  required={!prompt.optional}
                  allowEmpty={prompt.optional || prompt.secret}
                  onChange={onValueChange}
                />
              ) : (
                <select id={id} className="pa-input" disabled={disabled}
                  required={!prompt.optional} value={value}
                  onChange={event => onValueChange(event.currentTarget.value)}>
                  {(prompt.optional || prompt.secret) && <option value="">—</option>}
                  {prompt.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              )
            ) : isLongSecretPrompt(prompt) ? (
              <SecretTextarea
                id={id}
                value={value}
                placeholder={prompt.placeholder}
                disabled={disabled}
                required={!prompt.optional}
                allowKeyFile={isKeyFilePrompt(prompt)}
                onChange={onValueChange}
              />
            ) : (
              <input id={id} className="pa-input" type={prompt.secret ? 'password' : 'text'} autoComplete="off"
                required={!prompt.optional} spellCheck={false} placeholder={prompt.placeholder} value={value} disabled={disabled}
                onChange={event => onValueChange(event.currentTarget.value)} />
            )}
          </label>
        );
      })}
      <div className="pa-login-actions">
        {selected.kind === 'oauth' && (
          <Button size="sm" disabled={disabled || !!unavailable || unsupported || unavailableInput || !payload} onClick={submit}>
            {t('开始登录')}
          </Button>
        )}
        {(selected.kind === 'api' || selected.kind === 'desktop') && (
          <Button size="sm" disabled={disabled || !!unavailable || unsupported || unavailableInput || (pickedFile ? !canSubmitFile : !payload)} onClick={submit}>
            {selected.kind === 'desktop' ? t('导入桌面端登录态') : t('导入凭据')}
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={disabled} onClick={onClose}>{t('关闭')}</Button>
      </div>
    </section>
  );
}

function ChallengeBox({ session, disabled, autoPoll, diagnostic, onStep, onCallback, onCancel }: {
  session: Session;
  disabled: boolean;
  autoPoll: boolean;
  diagnostic?: LoginDiagnostic | null;
  onStep: (action: LoginStepAction, values: Record<string, string>, captcha?: Record<string, unknown>) => void;
  onCallback: (callbackUrl: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [values, setValues] = useState<LoginPromptValues>({});
  const [callbackUrl, setCallbackUrl] = useState('');
  const [captchaToken, setCaptchaToken] = useState<Record<string, unknown> | undefined>(undefined);
  const fields = session.challenge.fields ?? [];
  const fieldSignature = fields.map((field: LoginField) => `${field.name}:${(field.options ?? []).map(option => option.value).join(',')}`).join('|');
  const sms = session.challenge.kind === 'sms' ? session.challenge.sms : undefined;
  const qr = session.challenge.qr;
  const managed = session.challenge.managed;
  const captcha = session.challenge.kind !== 'sms' ? session.challenge.captcha : undefined;

  useEffect(() => {
    setValues({});
    setCallbackUrl('');
    setCaptchaToken(undefined);
  }, [session.id, session.phase, session.challenge.kind, session.challenge.instructions, fieldSignature]);

  // By default autoPoll is false so existing tests & manual operators stay in control;
  // callers enabling autoPoll trigger one poll after each server delay on waiting challenges.
  const delay = session.challenge.poll_after_ms ?? 0;
  const [pollCount, setPollCount] = useState(0);
  const [waiting, setWaiting] = useState(delay > 0);
  useEffect(() => {
    if (!(delay > 0) || session.phase !== 'pending') { setWaiting(false); return; }
    setWaiting(true);
    const timer = window.setTimeout(() => {
      setWaiting(false);
      if (autoPoll && !disabled && session.challenge.kind !== 'sms' && session.challenge.kind !== 'form') {
        setPollCount(count => count + 1);
        onStep('poll', {});
      }
    }, delay);
    return () => window.clearTimeout(timer);
  }, [delay, session.phase, pollCount, autoPoll, disabled, session.challenge.kind]); // eslint-disable-line react-hooks/exhaustive-deps

  const poll = () => {
    if (disabled || waiting || session.phase !== 'pending') return;
    if (delay > 0) { setWaiting(true); setPollCount(count => count + 1); }
    onStep('poll', {});
  };
  if (session.phase !== 'pending') {
    const phases = { completed: t('已完成'), cancelled: t('已取消'), revoked: t('已撤销'), expired: t('已过期'), failed: t('登录失败') };
    return (
      <section className="pa-login-panel-inner" aria-label={t('登录提示')}>
        {session.phase === 'failed' && diagnostic
          ? <LoginDiagnosticView message={phases[session.phase]} diagnostic={diagnostic} />
          : <p role="status">{phases[session.phase]}</p>}
      </section>
    );
  }
  const requiredMissing = fields.some(field => field.required && !(values[field.name] ?? field.options?.[0]?.value))
    || (session.challenge.kind === 'form' && !!captcha && captcha.type !== 'external' && !captchaToken);
  const submit = () => {
    if (disabled || requiredMissing || session.challenge.kind !== 'form') return;
    const payload: Record<string, string> = {};
    for (const field of fields) {
      if (field.options && field.options.length > 0) payload[field.name] = values[field.name] ?? field.options[0].value;
      else if (values[field.name] !== undefined) payload[field.name] = values[field.name];
    }
    setValues({});
    onStep('submit', payload, captchaToken);
  };
  const qrImgSrc = qr?.image_data_url
    ?? (qr?.svg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qr.svg)}` : undefined);

  return (
    <section className="pa-login-panel-inner" aria-label={t('登录提示')}>
      <p role="status">{session.kind === 'renewal' ? t('续期') : t('授权登录')} · {t('等待处理')}</p>
      <p>{t('以下内容为服务端返回的纯文本提示，页面不会执行插件 HTML 或脚本，也不会自动处理挑战。')}</p>
      <p className="pa-wrap">{session.challenge.instructions}</p>
      {session.challenge.hint && <p className="pa-login-hint">{session.challenge.hint}</p>}
      {session.challenge.retryable && (
        <p className="pa-login-hint">{t('当前步骤可重试，请完成操作后继续。')}</p>
      )}
      <LoginExternalLink
        authUrl={session.challenge.auth_url}
        nextUrl={session.challenge.next_url}
        userCode={session.challenge.user_code}
      />
      {qr && (
        <div className="pa-qr-box">
          {qrImgSrc && <img className="pa-qr-img" src={qrImgSrc} alt={t('扫码登录二维码')} />}
          {!qrImgSrc && qr.text && <QRCode value={qr.text} size={180} level="M" />}
          {qr.hint && <p className="pa-login-hint">{qr.hint}</p>}
          {qr.url && !qrImgSrc && <LoginExternalLink authUrl={qr.url} />}
        </div>
      )}
      {managed && (
        <LoginManagedStep
          managed={managed}
          disabled={disabled}
          onSave={() => onStep('submit', {})}
        />
      )}
      {sms && <LoginSmsFields sms={sms} disabled={disabled} onStep={onStep} />}
      {captcha && (
        <LoginCaptchaWidget
          challenge={captcha}
          disabled={disabled}
          onVerified={payload => setCaptchaToken(payload)}
        />
      )}
      {session.challenge.kind === 'form' && (fields.length > 0 || !!captcha) && (
        <div className="pa-field-group">
          {fields.length > 0 && (
            <p>{t('填写插件需要的手动输入；页面只发送到 AIGX 服务端，不会执行插件 HTML 或脚本。')}</p>
          )}
          {fields.map(field => (
            <label key={field.name} className="pa-field">
              <span>{field.label} ({field.name}){field.secret ? ` · ${t('敏感输入')}` : ''}{field.required ? ` · ${t('必填')}` : ''}</span>
              {field.options && field.options.length > 0 ? (
                field.options.length > 8 ? (
                  <SearchableSelect
                    value={values[field.name] ?? field.options[0].value}
                    options={field.options}
                    disabled={disabled}
                    onChange={val => setValues(current => ({ ...current, [field.name]: val }))}
                  />
                ) : (
                  <select className="pa-input" value={values[field.name] ?? field.options[0].value} disabled={disabled}
                    onChange={event => setValues(current => ({ ...current, [field.name]: event.target.value }))}>
                    {field.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select>
                )
              ) : (
                <input className="pa-input" type={field.secret ? 'password' : 'text'} autoComplete="off"
                  value={values[field.name] ?? ''} disabled={disabled}
                  onChange={event => setValues(current => ({ ...current, [field.name]: event.target.value }))} />
              )}
            </label>
          ))}
          <Button size="sm" disabled={disabled || requiredMissing} onClick={submit}>{t('提交')}</Button>
        </div>
      )}
      {!sms && (session.challenge.kind === 'awaiting_callback'
        || (session.challenge.kind === 'awaiting_authorization' && !!session.challenge.callback_input)) && (
        <div className="pa-field-group">
          <label className="pa-field">
            <span>{t('按插件提示粘贴回调地址或授权码')}</span>
            <input className="pa-input" type="password" autoComplete="off" spellCheck={false} value={callbackUrl} disabled={disabled}
              onChange={event => setCallbackUrl(event.target.value)} />
          </label>
          {session.challenge.callback_input === 'code' && (
            <p className="pa-login-hint">{t('当前插件支持直接粘贴授权码或令牌提交。')}</p>
          )}
          <Button size="sm" disabled={disabled || callbackUrl.trim() === ''} onClick={() => {
            const value = callbackUrl;
            setCallbackUrl('');
            onCallback(value);
          }}>
            {t('提交回调信息')}
          </Button>
        </div>
      )}
      <div className="pa-login-actions">
        {(session.challenge.kind !== 'sms' && session.challenge.kind !== 'qr') && (
          <Button size="sm" variant="outline" disabled={disabled || waiting} onClick={poll}>{t('继续检查')}</Button>
        )}
        <Button size="sm" variant="ghost" disabled={disabled} onClick={onCancel}>{t('取消登录')}</Button>
      </div>
    </section>
  );
}
