/**
 * WorkBuddy 1:1 A2A 添加账号表单。
 *
 * 严格对齐 Agent2API `add-workbuddy-provider.tsx` + `add-dynamic-provider.tsx` +
 * `plugin-login-form.tsx` + `plugin-login-external-link.tsx` 的视觉结构与交互文案：
 *   1. 「添加方式」全宽分段控件（网页登录 / 导入凭证文件 / 导入桌面端登录态，或插件动态声明）
 *   2. 方式说明文案
 *   3. 当前方式表单区（授权链接卡片 / 统一凭证拖放框 / 本机桌面端导入提示）
 *   4. 「账号备注」macOS 分组卡片
 *   5. 「凭证仅用于当前账号的登录和保存」安全说明
 *   6. AIGX 绑定细节（多来源时直接选；否则折叠在「高级绑定选项」）
 *   7. 固定底栏：左侧「更换提供商」，右侧主操作按钮（portal 至 footerHost）
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FileJson,
  Link2,
  Loader2,
  Shield,
  Trash2,
  Upload,
} from 'lucide-react';
import Button from '../../../components/ui/Button';
import Select from '../../../components/ui/Select';
import { sourceLabel } from '../mappers';
import type { PluginSourceMatch } from '../../../api/pluginPreview';
import type { LoginMethodInfo, LoginMethodPrompt, PreEnrollment } from '../types';
import { promptValue, visiblePrompts } from '../methodInputs';

export type WorkBuddyEdition = 'cn' | 'intl';
export type WorkBuddyMode = 'web' | 'file' | 'desktop';

export type WorkBuddyUploadItem = {
  id: string;
  fileName: string;
  size: number;
  content?: string;
  base64?: string;
  isZsb: boolean;
  detectedEdition: WorkBuddyEdition | null;
  accountCount: number;
  valid: boolean;
  error?: string;
};

export type WorkBuddySubmitInput =
  | {
    kind: 'web';
    edition: WorkBuddyEdition;
    method?: LoginMethodInfo;
    inputs: Record<string, string>;
    noAutoOpen: boolean;
  }
  | {
    kind: 'file';
    edition: WorkBuddyEdition;
    method?: LoginMethodInfo;
    inputs: Record<string, string>;
    uploads: WorkBuddyUploadItem[];
    rawText: string;
    bundlePassword: string;
  }
  | {
    kind: 'desktop';
    edition: WorkBuddyEdition;
    method?: LoginMethodInfo;
    inputs: Record<string, string>;
  };

const NO_AUTO_OPEN_KEY = 'aigx:login-no-auto-open';

const WORKBUDDY_AUTH_PATH =
  '官方客户端凭证目录：Windows 是 C:\\Users\\<你的用户名>\\AppData\\Local\\CodeBuddyExtension\\Data\\Public\\auth，macOS 是 ~/Library/Application Support/CodeBuddyExtension/Data/Public/auth';

export function isWorkbuddyProvider(providerId: string | undefined): boolean {
  if (!providerId) return false;
  const bare = providerId.trim().toLowerCase().replace(/^agent2api-wasm-/, '');
  return bare === 'workbuddy' || bare.startsWith('workbuddy-');
}

function fixedEditionOf(providerId: string, label?: string): WorkBuddyEdition | null {
  const bare = providerId.trim().toLowerCase().replace(/^agent2api-wasm-/, '');
  if (bare === 'workbuddy-intl' || bare === 'workbuddy-ai') return 'intl';
  if (bare === 'workbuddy-cn') return 'cn';
  const text = (label || '').trim();
  if (/国内版|\bCN\b/i.test(text) && !/国际版/.test(text)) return 'cn';
  if (/国际版|\bAI\b|\bINTL\b/i.test(text) && !/国内版/.test(text)) return 'intl';
  return null;
}

function credentialFieldOf(
  record: Record<string, unknown>,
  keys: string[],
  nestedKey: string,
): string {
  const nested = record[nestedKey];
  const sources: Array<Record<string, unknown>> = [];
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    sources.push(nested as Record<string, unknown>);
  }
  sources.push(record);
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return '';
}

export function detectWorkbuddyEditionFromJson(record: Record<string, unknown>): WorkBuddyEdition | null {
  const domain = credentialFieldOf(record, ['domain'], 'auth');
  if (/workbuddy\.ai|codebuddy\.ai/i.test(domain)) return 'intl';
  if (/workbuddy\.cn|codebuddy\.cn|copilot\.tencent\.com/i.test(domain)) return 'cn';
  const realm = credentialFieldOf(record, ['realm', 'region', 'edition'], '').toLowerCase();
  if (['intl', 'international', 'global', 'ai', 'workbuddy-ai', 'workbuddyai', 'en'].includes(realm)) return 'intl';
  if (['cn', 'china', 'mainland', 'workbuddy', 'zh', 'cn-intl'].includes(realm)) return 'cn';
  const provider = credentialFieldOf(record, ['provider'], '').toLowerCase();
  if (provider === 'workbuddy-intl') return 'intl';
  if (provider === 'workbuddy') return 'cn';
  return null;
}

function inspectJsonCredential(text: string): {
  valid: boolean;
  detectedEdition: WorkBuddyEdition | null;
  accountCount: number;
  error?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { valid: false, detectedEdition: null, accountCount: 0, error: '选择的文件不是合法 JSON' };
  }
  if (Array.isArray(parsed)) {
    const validItems = parsed.filter(item => item && typeof item === 'object' && !Array.isArray(item)) as Array<Record<string, unknown>>;
    if (validItems.length === 0) {
      return { valid: false, detectedEdition: null, accountCount: 0, error: '不是有效的凭证文件：内容要是一个 JSON 对象' };
    }
    return {
      valid: true,
      detectedEdition: detectWorkbuddyEditionFromJson(validItems[0]),
      accountCount: validItems.length,
    };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, detectedEdition: null, accountCount: 0, error: '不是有效的凭证文件：内容要是一个 JSON 对象' };
  }
  const record = parsed as Record<string, unknown>;
  if (Array.isArray(record.accounts)) {
    const list = record.accounts.filter(item => item && typeof item === 'object' && !Array.isArray(item)) as Array<Record<string, unknown>>;
    return {
      valid: list.length > 0,
      detectedEdition: list.length > 0 ? detectWorkbuddyEditionFromJson(list[0]) : null,
      accountCount: list.length,
      ...(list.length === 0 ? { error: '不是有效的凭证文件：需要包含 accessToken 与 uid' } : {}),
    };
  }
  const accessToken = credentialFieldOf(record, ['accessToken', 'token', 'access_token'], 'auth');
  const uid = credentialFieldOf(record, ['uid', 'userId', 'user_id', 'id'], 'account');
  if (!accessToken || (!uid && !credentialFieldOf(record, ['refreshToken', 'refresh_token'], 'auth'))) {
    return {
      valid: false,
      detectedEdition: detectWorkbuddyEditionFromJson(record),
      accountCount: 0,
      error: '不是有效的凭证文件：需要包含 accessToken 与 uid',
    };
  }
  return {
    valid: true,
    detectedEdition: detectWorkbuddyEditionFromJson(record),
    accountCount: 1,
  };
}

function readNoAutoOpenPref(): boolean {
  try {
    return window.localStorage.getItem(NO_AUTO_OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

function writeNoAutoOpenPref(next: boolean): void {
  try {
    window.localStorage.setItem(NO_AUTO_OPEN_KEY, next ? '1' : '0');
  } catch {
    /* ignore storage denial */
  }
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Read failed'));
    reader.readAsDataURL(file);
  });
}

function readFileAsText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('Read failed'));
    reader.readAsText(file);
  });
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fallback below */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

type MethodOption = {
  key: string;
  mode: WorkBuddyMode;
  label: string;
  method?: LoginMethodInfo;
  disabled?: boolean;
  title?: string;
};

function buildMethodOptions(
  liveMethods: LoginMethodInfo[] | null,
  t: (k: string) => string,
): MethodOption[] {
  if (liveMethods && liveMethods.length > 0) {
    const mapped: MethodOption[] = liveMethods.map(m => {
      const mode: WorkBuddyMode = m.kind === 'desktop'
        ? 'desktop'
        : m.kind === 'api' || m.file
          ? 'file'
          : 'web';
      return {
        key: `m:${m.method_index}`,
        mode,
        label: t(m.label),
        method: m,
        disabled: Boolean(m.unavailable_reason),
        title: m.unavailable_reason || m.label,
      };
    });
    if (!mapped.some(o => o.mode === 'file')) {
      mapped.push({ key: 'builtin:file', mode: 'file', label: t('导入凭证文件') });
    }
    if (!mapped.some(o => o.mode === 'desktop')) {
      mapped.push({ key: 'builtin:desktop', mode: 'desktop', label: t('导入桌面端登录态') });
    }
    return mapped;
  }
  return [
    { key: 'builtin:web', mode: 'web', label: t('网页登录') },
    { key: 'builtin:file', mode: 'file', label: t('导入凭证文件') },
    { key: 'builtin:desktop', mode: 'desktop', label: t('导入桌面端登录态') },
  ];
}

export default function WorkBuddyA2aAddForm({
  provider,
  providerLabel,
  locks,
  lockIndex,
  onChangeLockIndex,
  tenant,
  onChangeTenant,
  label,
  onChangeLabel,
  group,
  onChangeGroup,
  liveMethods,
  liveMethodsLoading,
  pending,
  error,
  authUrl,
  browserOpened,
  waiting,
  authorizationPanel,
  footerHost,
  onBack,
  onCancelWait,
  onSubmit,
}: {
  provider: string;
  providerLabel: string;
  locks: PluginSourceMatch[];
  lockIndex: string;
  onChangeLockIndex: (next: string) => void;
  preEnrollments?: PreEnrollment[];
  tenant: string;
  onChangeTenant: (next: string) => void;
  label: string;
  onChangeLabel: (next: string) => void;
  group: string;
  onChangeGroup: (next: string) => void;
  liveMethods: LoginMethodInfo[] | null;
  liveMethodsLoading: boolean;
  pending: boolean;
  error: string;
  authUrl?: string;
  browserOpened?: boolean;
  waiting?: boolean;
  authorizationPanel?: ReactNode;
  footerHost: HTMLElement | null;
  onBack: () => void;
  onCancelWait?: () => void;
  onSubmit: (input: WorkBuddySubmitInput) => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const idPrefix = useId();
  const lockedEdition = useMemo(() => fixedEditionOf(provider, providerLabel), [provider, providerLabel]);
  const [edition, setEdition] = useState<WorkBuddyEdition>(lockedEdition ?? 'cn');
  const options = useMemo(() => buildMethodOptions(liveMethods, t), [liveMethods, t]);
  const [selectedKey, setSelectedKey] = useState<string>(() => options[0]?.key ?? 'builtin:web');
  const [promptInputs, setPromptInputs] = useState<Record<string, Record<string, string>>>({});
  const [noAutoOpen, setNoAutoOpen] = useState<boolean>(readNoAutoOpenPref);
  const [copied, setCopied] = useState(false);
  const [showAuthPath, setShowAuthPath] = useState(false);
  const [rawText, setRawText] = useState('');
  const [concealed, setConcealed] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [uploads, setUploads] = useState<WorkBuddyUploadItem[]>([]);
  const [bundlePassword, setBundlePassword] = useState('');
  const [localError, setLocalError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (lockedEdition) setEdition(lockedEdition);
  }, [lockedEdition]);

  useEffect(() => {
    if (!options.some(o => o.key === selectedKey)) {
      const next = options.find(o => !o.disabled) ?? options[0];
      if (next) setSelectedKey(next.key);
    }
  }, [options, selectedKey]);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  const activeOption = options.find(o => o.key === selectedKey) ?? options[0];
  const activeMethod = activeOption?.method;
  const activeMode: WorkBuddyMode = activeOption?.mode ?? 'web';
  const currentInputs = useMemo(
    () => (activeMethod ? (promptInputs[String(activeMethod.method_index)] ?? {}) : {}),
    [activeMethod, promptInputs],
  );
  const shownPrompts: LoginMethodPrompt[] = useMemo(
    () => (activeMethod ? visiblePrompts(activeMethod, currentInputs).filter(p => p.key !== 'name') : []),
    [activeMethod, currentInputs],
  );

  const lockReady = lockIndex !== '' && Boolean(locks[Number(lockIndex)]);
  const effectiveDisabled = pending || Boolean(waiting);

  const pastedInspection = useMemo(() => {
    if (uploads.length > 0 || !rawText.trim()) return null;
    return inspectJsonCredential(rawText.trim());
  }, [uploads.length, rawText]);

  const requiresBundlePassword = uploads.some(u => u.isZsb);
  const totalAccounts = uploads.length > 0
    ? uploads.reduce((sum, u) => sum + Math.max(0, u.accountCount), 0)
    : (pastedInspection?.accountCount ?? 0);
  const detectedFileEdition = uploads.find(u => u.detectedEdition)?.detectedEdition ?? pastedInspection?.detectedEdition ?? null;
  const hasFileData = uploads.length > 0 || rawText.trim().length > 0;
  const fileInvalid = uploads.some(u => !u.valid) || Boolean(pastedInspection && !pastedInspection.valid);

  const handleToggleNoAutoOpen = (checked: boolean) => {
    setNoAutoOpen(checked);
    writeNoAutoOpenPref(checked);
  };

  const handleCopyUrl = async () => {
    if (!authUrl) return;
    const ok = await copyToClipboard(authUrl);
    if (ok) {
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } else {
      urlInputRef.current?.select();
    }
  };

  const handleOpenUrl = () => {
    if (!authUrl) return;
    window.open(authUrl, '_blank', 'noopener,noreferrer');
  };

  const ingestFiles = async (fileList: FileList | File[]) => {
    setLocalError('');
    const next: WorkBuddyUploadItem[] = [];
    for (const file of Array.from(fileList)) {
      if (file.size > 4 * 1024 * 1024) {
        next.push({
          id: `${file.name}-${file.size}-${Math.random().toString(36).slice(2, 7)}`,
          fileName: file.name,
          size: file.size,
          isZsb: false,
          detectedEdition: null,
          accountCount: 0,
          valid: false,
          error: '文件大小超出限制（最大 4 MB）',
        });
        continue;
      }
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.zsb')) {
        const base64 = await readFileAsBase64(file);
        next.push({
          id: `${file.name}-${file.size}-${Math.random().toString(36).slice(2, 7)}`,
          fileName: file.name,
          size: file.size,
          base64,
          isZsb: true,
          detectedEdition: null,
          accountCount: 1,
          valid: true,
        });
        continue;
      }
      const text = await readFileAsText(file);
      const check = inspectJsonCredential(text);
      const nameEdition: WorkBuddyEdition | null = lower.includes('workbuddy-desktop-ai')
        ? 'intl'
        : lower.includes('workbuddy-desktop.info') || lower.includes('workbuddy-cn')
          ? 'cn'
          : null;
      next.push({
        id: `${file.name}-${file.size}-${Math.random().toString(36).slice(2, 7)}`,
        fileName: file.name,
        size: file.size,
        content: text,
        isZsb: false,
        detectedEdition: check.detectedEdition ?? nameEdition,
        accountCount: check.accountCount,
        valid: check.valid,
        error: check.error,
      });
    }
    setUploads(prev => [...prev, ...next]);
  };

  const triggerSubmit = () => {
    setLocalError('');
    if (!lockReady) {
      setLocalError(t('该插件还没有记录原包来源，请先在插件页完成安装或校验原包。'));
      return;
    }
    if (activeMode === 'web') {
      void onSubmit({
        kind: 'web',
        edition,
        method: activeMethod,
        inputs: currentInputs,
        noAutoOpen,
      });
      return;
    }
    if (activeMode === 'file') {
      if (!hasFileData) {
        fileInputRef.current?.click();
        return;
      }
      if (fileInvalid) {
        const msg = uploads.find(u => u.error)?.error ?? pastedInspection?.error ?? '不是有效的凭证文件：需要包含 accessToken 与 uid';
        setLocalError(t(msg));
        return;
      }
      if (requiresBundlePassword && !bundlePassword.trim()) {
        setLocalError(t('请输入 zcode-switch 导出 .zsb 时设置的口令'));
        return;
      }
      void onSubmit({
        kind: 'file',
        edition: detectedFileEdition ?? edition,
        method: activeMethod,
        inputs: currentInputs,
        uploads,
        rawText: rawText.trim(),
        bundlePassword: bundlePassword.trim(),
      });
      return;
    }
    void onSubmit({
      kind: 'desktop',
      edition,
      method: activeMethod,
      inputs: currentInputs,
    });
  };

  const primaryButtonLabel = (() => {
    if (waiting) return t('等待网页登录…');
    if (pending) return activeMode === 'web' ? t('等待网页登录…') : t('导入中…');
    if (activeMode === 'web') return t('打开网页登录');
    if (activeMode === 'desktop') return t('从本机导入桌面端登录态');
    if (!hasFileData) return t('选择凭证文件导入');
    if (requiresBundlePassword) return t('解密并导入');
    if (totalAccounts > 1) return t('批量导入 {{count}} 个账号', { count: totalAccounts });
    return t('导入并添加');
  })();

  const instructionsText = (() => {
    if (activeMethod?.instructions) return activeMethod.instructions;
    if (activeMode === 'web') return t('完成登录后自动加入账号列表，昵称取自上游。');
    if (activeMode === 'file') {
      return t('选择官方客户端的登录态凭证文件（workbuddy-desktop.info / workbuddy-desktop-ai.info）或 wb2api 导出的账号 JSON（嵌套 / 扁平形均可）。');
    }
    return t('读本机官方客户端（Tencent WorkBuddy / WorkBuddy AI）当前登录的账号：自动定位其凭证目录里最新的登录态文件（需已在本机官方客户端登录）。导入后由网关自动续期，无需跟随 2 小时时效手动换令牌。');
  })();

  const footerContent = (
    <div className="acct-add-foot-wrap">
      <div className="acct-add-foot-left">
        <Button variant="ghost" size="sm" disabled={pending} onClick={onBack}>
          <ChevronLeft size={15} aria-hidden="true" />
          {t('更换提供商')}
        </Button>
      </div>
      <div className="acct-add-foot-right">
        {activeMode === 'web' && (
          <span className="acct-add-foot-note">
            {waiting ? t('等待网页登录…') : t('完成后自动加入列表')}
          </span>
        )}
        {waiting && onCancelWait && (
          <Button variant="outline" size="sm" onClick={onCancelWait}>
            {t('取消等待')}
          </Button>
        )}
        <Button
          size="sm"
          disabled={effectiveDisabled || !lockReady || (activeMode === 'file' && hasFileData && fileInvalid)}
          onClick={triggerSubmit}
        >
          {(pending || waiting) && <Loader2 size={14} className="spin" aria-hidden="true" />}
          {primaryButtonLabel}
        </Button>
      </div>
    </div>
  );

  const visibleError = localError || error;

  return (
    <div className="plugin-account-form" data-provider={provider}>
      {liveMethodsLoading && (
        <p role="status" className="plugin-login-loading">
          <Loader2 size={14} className="spin" aria-hidden="true" />
          {t('正在读取插件登录方式…')}
        </p>
      )}

      {!lockedEdition && (
        <div className="plugin-login-method-section">
          <span>{t('账号版本')}</span>
          <div className="plugin-login-methods" role="group" aria-label={t('账号版本')}>
            <button
              type="button"
              className="plugin-login-seg-btn"
              aria-pressed={edition === 'cn'}
              disabled={effectiveDisabled}
              onClick={() => setEdition('cn')}
            >
              {t('国内版（WorkBuddy）')}
            </button>
            <button
              type="button"
              className="plugin-login-seg-btn"
              aria-pressed={edition === 'intl'}
              disabled={effectiveDisabled}
              onClick={() => setEdition('intl')}
            >
              {t('国际版（WorkBuddy AI）')}
            </button>
          </div>
        </div>
      )}

      {!liveMethodsLoading && (
        <div className="plugin-login-method-section">
          <span>{t('添加方式')}</span>
          <div className="plugin-login-methods" role="group" aria-label={t('添加方式')}>
            {options.map(opt => (
              <button
                key={opt.key}
                type="button"
                className="plugin-login-seg-btn"
                aria-pressed={activeOption?.key === opt.key}
                disabled={effectiveDisabled || opt.disabled}
                title={opt.title}
                onClick={() => {
                  setSelectedKey(opt.key);
                  setLocalError('');
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {!liveMethodsLoading && (
        <p className="plugin-login-instructions">{instructionsText}</p>
      )}

      {!liveMethodsLoading && (
        <div className="plugin-login-content">
          {activeMode === 'web' && (
            <>
              <div className="plugin-login-external-box">
                <div className="plugin-login-link-head">
                  <label htmlFor={`${idPrefix}-auth-url`}>{t('授权链接')}</label>
                  {authUrl && browserOpened !== undefined && (
                    <span className="plugin-login-link-badge">
                      {browserOpened ? t('已唤起浏览器') : t('待手动打开')}
                    </span>
                  )}
                </div>
                <div className="plugin-login-link-group">
                  <Link2 size={14} aria-hidden="true" />
                  <input
                    ref={urlInputRef}
                    id={`${idPrefix}-auth-url`}
                    type="text"
                    readOnly
                    className="plugin-login-link-input"
                    value={authUrl || ''}
                    placeholder={t('点击下方按钮后将在此生成授权链接，可复制或手动打开')}
                  />
                  <span className="plugin-login-link-sep" aria-hidden="true" />
                  <button
                    type="button"
                    className={`plugin-login-link-btn${copied ? ' is-copied' : ''}`}
                    disabled={!authUrl}
                    onClick={() => void handleCopyUrl()}
                  >
                    {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                    <span>{copied ? t('已复制') : t('复制')}</span>
                  </button>
                  <button
                    type="button"
                    className="plugin-login-link-btn is-primary"
                    disabled={!authUrl}
                    onClick={handleOpenUrl}
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>{t('打开')}</span>
                  </button>
                </div>
                <label className="plugin-login-checkbox-label">
                  <input
                    type="checkbox"
                    checked={noAutoOpen}
                    disabled={effectiveDisabled}
                    onChange={e => handleToggleNoAutoOpen(e.currentTarget.checked)}
                  />
                  <span>{t('不自动打开浏览器，仅生成链接')}</span>
                </label>
              </div>
              {authorizationPanel}
            </>
          )}

          {activeMode === 'file' && (
            <>
              <p className="acct-dlg-row-desc">
                {t('也支持本软件导出的单账号 JSON 文件，保留账号凭证与附加信息。')}
              </p>
              <button
                type="button"
                className="wb-file-help-link"
                onClick={() => setShowAuthPath(v => !v)}
              >
                {t('凭证文件在哪？')}
              </button>
              {showAuthPath && (
                <div className="wb-file-help-box" role="note">
                  {t(WORKBUDDY_AUTH_PATH)}
                </div>
              )}

              <div className="cred-field">
                <div className="cred-label-row">
                  <label htmlFor={`${idPrefix}-cred`}>{t('凭证文件或 JSON 内容')}</label>
                  {rawText && uploads.length === 0 && (
                    <button
                      type="button"
                      className="plugin-login-link-btn"
                      onClick={() => setConcealed(v => !v)}
                    >
                      {concealed ? <Eye size={13} aria-hidden="true" /> : <EyeOff size={13} aria-hidden="true" />}
                      <span>{concealed ? t('显示') : t('隐藏')}</span>
                    </button>
                  )}
                </div>

                <div
                  className={`cred-box${dragOver ? ' is-dragover' : ''}`}
                  onDragOver={e => { e.preventDefault(); if (!effectiveDisabled) setDragOver(true); }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={e => {
                    e.preventDefault();
                    setDragOver(false);
                    if (!effectiveDisabled && e.dataTransfer.files?.length) {
                      void ingestFiles(e.dataTransfer.files);
                    }
                  }}
                >
                  {dragOver && (
                    <div className="cred-drop-overlay">
                      <Upload size={18} aria-hidden="true" />
                      <span>{t('松开即可读取凭证文件')}</span>
                    </div>
                  )}

                  {uploads.length > 0 ? (
                    <div className="cred-files">
                      {uploads.map(item => (
                        <div key={item.id} className="cred-file-row">
                          <FileJson size={16} aria-hidden="true" />
                          <div className="cred-file-info">
                            <span className="cred-file-name">{item.fileName}</span>
                            <span className="cred-file-meta">
                              {item.valid
                                ? `${item.isZsb ? t('.zsb 加密包') : t('已识别 {{count}} 个账号', { count: item.accountCount })}${item.detectedEdition ? ` · ${item.detectedEdition === 'intl' ? t('国际版') : t('国内版')}` : ''}`
                                : t(item.error || '文件无效')}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="plugin-login-link-btn"
                            aria-label={t('移除 {{name}}', { name: item.fileName })}
                            disabled={effectiveDisabled}
                            onClick={() => setUploads(prev => prev.filter(x => x.id !== item.id))}
                          >
                            <Trash2 size={14} aria-hidden="true" />
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <textarea
                      id={`${idPrefix}-cred`}
                      className={`cred-textarea${concealed ? ' is-concealed' : ''}`}
                      value={rawText}
                      disabled={effectiveDisabled}
                      spellCheck={false}
                      placeholder={t('粘贴凭证 JSON 内容，或将 .info / .json / .zsb 文件拖入此处')}
                      onChange={e => {
                        setRawText(e.currentTarget.value);
                        setLocalError('');
                      }}
                    />
                  )}

                  <div className="cred-bar">
                    <span className={`cred-bar-status${hasFileData && !fileInvalid ? ' is-ok' : fileInvalid ? ' is-warn' : ''}`}>
                      <span className="cred-status-dot" aria-hidden="true" />
                      <span>
                        {!hasFileData
                          ? t('支持 .info / .json / .zsb')
                          : fileInvalid
                            ? t(uploads.find(u => u.error)?.error ?? pastedInspection?.error ?? '凭证格式无效')
                            : t('已就绪 · {{count}} 个账号', { count: totalAccounts })}
                      </span>
                    </span>
                    <div className="cred-bar-actions">
                      {hasFileData && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={effectiveDisabled}
                          onClick={() => {
                            setUploads([]);
                            setRawText('');
                            setBundlePassword('');
                            setLocalError('');
                          }}
                        >
                          {t('清空')}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={effectiveDisabled}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <Upload size={13} aria-hidden="true" />
                        {t('选择文件')}
                      </Button>
                    </div>
                  </div>
                </div>

                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".info,.json,.zsb,application/json"
                  multiple
                  hidden
                  onChange={e => {
                    if (e.currentTarget.files?.length) {
                      void ingestFiles(e.currentTarget.files);
                    }
                    e.currentTarget.value = '';
                  }}
                />
              </div>

              {detectedFileEdition && detectedFileEdition !== edition && (
                <div className="wb-alert-warn" role="status">
                  <AlertTriangle size={15} aria-hidden="true" />
                  <div>
                    <strong>{t('检测到版本差异')}</strong>
                    <span>
                      {t('文件是{{edition}}凭证，已按该版本导入', {
                        edition: detectedFileEdition === 'intl' ? t('国际版') : t('国内版'),
                      })}
                    </span>
                  </div>
                </div>
              )}

              {requiresBundlePassword && (
                <div className="plugin-login-field">
                  <label htmlFor={`${idPrefix}-bundle-pw`}>{t('导出包口令')}</label>
                  <input
                    id={`${idPrefix}-bundle-pw`}
                    type="password"
                    className="pa-input"
                    autoComplete="new-password"
                    value={bundlePassword}
                    disabled={effectiveDisabled}
                    placeholder={t('请输入 zcode-switch 导出 .zsb 时设置的口令')}
                    onChange={e => { setBundlePassword(e.currentTarget.value); setLocalError(''); }}
                  />
                </div>
              )}
            </>
          )}

          {activeMode === 'desktop' && (
            <div className="wb-alert-warn" role="note">
              <AlertTriangle size={16} aria-hidden="true" />
              <div>
                <strong>{t('需要网关本机环境')}</strong>
                <span>
                  {t('“本机”指运行网关的机器，不是打开面板的电脑。远程浏览器也可以发起，但网关本机可能需要安装客户端并已登录；是否可用由网关返回结果决定。')}
                </span>
              </div>
            </div>
          )}

          {activeMethod && shownPrompts.length > 0 && (
            <div className="plugin-login-fields">
              {shownPrompts.map(prompt => {
                const inputId = `${idPrefix}-p-${prompt.key}`;
                const val = promptValue(prompt, currentInputs);
                return (
                  <div key={prompt.key} className="plugin-login-field">
                    <label htmlFor={inputId}>
                      {prompt.label}
                      {prompt.optional && <span className="plugin-login-optional"> {t('可选')}</span>}
                    </label>
                    {prompt.options && prompt.options.length > 0 ? (
                      <Select
                        id={inputId}
                        value={val}
                        disabled={effectiveDisabled}
                        onChange={e => {
                          const v = e.currentTarget.value;
                          setPromptInputs(prev => ({
                            ...prev,
                            [String(activeMethod.method_index)]: {
                              ...(prev[String(activeMethod.method_index)] ?? {}),
                              [prompt.key]: v,
                            },
                          }));
                        }}
                      >
                        {prompt.optional && <option value="">{t('不填写（可选）')}</option>}
                        {prompt.options.map(opt => (
                          <option key={opt.value} value={opt.value}>{opt.label}</option>
                        ))}
                      </Select>
                    ) : (
                      <input
                        id={inputId}
                        className="pa-input"
                        type={prompt.secret ? 'password' : 'text'}
                        value={val}
                        disabled={effectiveDisabled}
                        autoComplete={prompt.secret ? 'new-password' : 'off'}
                        placeholder={prompt.placeholder}
                        onChange={e => {
                          const v = e.currentTarget.value;
                          setPromptInputs(prev => ({
                            ...prev,
                            [String(activeMethod.method_index)]: {
                              ...(prev[String(activeMethod.method_index)] ?? {}),
                              [prompt.key]: v,
                            },
                          }));
                        }}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {visibleError && (
        <p role="alert" className="pa-wiz-error">{visibleError}</p>
      )}

      <div className="acct-dlg-group-wrap">
        <div className="acct-dlg-group-label">{t('账号备注')}</div>
        <div className="acct-dlg-group">
          <div className="acct-dlg-block">
            <label htmlFor={`${idPrefix}-remark`} className="acct-dlg-field-label">
              <span>{t('备注名')}</span>
              <span className="plugin-login-optional">{t('可选')}</span>
            </label>
            <input
              id={`${idPrefix}-remark`}
              type="text"
              className="pa-input"
              maxLength={64}
              value={label}
              disabled={effectiveDisabled}
              placeholder={t('可选，留空使用账号昵称')}
              onChange={e => onChangeLabel(e.currentTarget.value)}
            />
          </div>
        </div>
      </div>

      <p className="plugin-login-security">
        <Shield size={14} aria-hidden="true" />
        <span>{t('凭证仅用于当前账号的登录和保存')}</span>
      </p>

      {locks.length > 1 && (
        <Select
          label={t('已记录的原包来源')}
          value={lockIndex}
          disabled={effectiveDisabled}
          onChange={e => onChangeLockIndex(e.currentTarget.value)}
        >
          <option value="">{t('选择已记录的来源')}</option>
          {locks.map((item, index) => (
            <option key={`${item.id}:${item.version}:${item.archive_sha256}`} value={String(index)}>
              {sourceLabel(item)} · {item.archive_sha256.slice(0, 12)}
            </option>
          ))}
        </Select>
      )}

      {locks.length === 0 && (
        <p role="alert" className="pa-wiz-error">
          {t('该插件还没有记录原包来源，请先在插件页完成安装或校验原包。')}
        </p>
      )}

      <details className="acct-dlg-advanced">
        <summary>{t('高级绑定选项')}</summary>
        <div className="acct-dlg-advanced-body">
          {locks.length === 1 && (
            <p className="acct-dlg-row-desc">
              {t('原包来源')}：{sourceLabel(locks[0])} · <code>{locks[0].archive_sha256.slice(0, 12)}</code>
            </p>
          )}
          <label className="pa-add-tenant">
            <span>{t('租户标识（可选）')}</span>
            <input
              className="pa-input"
              value={tenant}
              maxLength={64}
              disabled={effectiveDisabled}
              placeholder="default"
              onChange={e => onChangeTenant(e.currentTarget.value)}
            />
          </label>
          <label className="pa-add-tenant">
            <span>{t('自定义分组（可选，仅用于账号页筛选与展示）')}</span>
            <input
              className="pa-input"
              value={group}
              maxLength={64}
              disabled={effectiveDisabled}
              onChange={e => onChangeGroup(e.currentTarget.value)}
            />
          </label>
        </div>
      </details>

      {footerHost ? createPortal(footerContent, footerHost) : footerContent}
    </div>
  );
}
