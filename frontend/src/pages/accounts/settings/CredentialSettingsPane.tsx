import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../../components/ui/Button';
import { apiExport } from './apiAccess';
import type { Account, LoginMethodInfo, LoginPromptValues } from '../types';
import { declaredMethods } from '../addAccountDeclaredFields';
import { changePrompt, methodInputs, promptValue, visiblePrompts } from '../methodInputs';
import { credentialView, formatDateTime } from '../mappers';
import { ensureSettingsI18n, translateWithVars } from './settingsI18n';

export default function CredentialSettingsPane({
  account,
  pending,
  disabled,
  dirty,
  onLogin,
  onRenew,
  onRevoke,
  onDelete,
  onReveal,
  onCredentialImported,
}: {
  account: Account;
  pending: boolean;
  disabled: boolean;
  dirty: boolean;
  onLogin: (account: Account) => void;
  onRenew: (account: Account) => void;
  onRevoke: (account: Account) => void;
  onDelete?: (account: Account) => void;
  onReveal: () => void;
  onCredentialImported?: (account: Account) => void;
}) {
  const { t, i18n } = useTranslation();
  ensureSettingsI18n();
  const view = credentialView(account.credential, Date.now());
  const [importOpen, setImportOpen] = useState(false);
  const [methodsState, setMethodsState] = useState<{ loading: boolean; methods: LoginMethodInfo[] }>({ loading: false, methods: [] });
  const [selectedIndex, setSelectedIndex] = useState('');
  const [values, setValues] = useState<LoginPromptValues>({});
  const [importBusy, setImportBusy] = useState(false);
  const [importNotice, setImportNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const importAbort = useRef<AbortController | null>(null);

  useEffect(() => () => { importAbort.current?.abort(); }, []);

  const loadMethods = async () => {
    const discoverFn = apiExport('discoverLoginMethods');
    if (importAbort.current || !discoverFn) return;
    const controller = new AbortController();
    importAbort.current = controller;
    setMethodsState(current => ({ ...current, loading: true }));
    try {
      const raw = await discoverFn(controller.signal, account.id, i18n?.language || 'zh');
      if (controller.signal.aborted) return;
      const methods = declaredMethods(Array.isArray(raw) ? raw : []);
      setMethodsState({ loading: false, methods });
      const first = methods.find(m => !m.unavailable_reason) ?? methods[0];
      if (first) {
        setSelectedIndex(String(first.method_index));
        setValues({});
      }
    } catch {
      if (!controller.signal.aborted) setMethodsState({ loading: false, methods: [] });
    } finally {
      if (importAbort.current === controller) importAbort.current = null;
    }
  };

  const toggleImport = () => {
    if (importOpen) {
      importAbort.current?.abort();
      setImportOpen(false);
      setImportBusy(false);
      setValues({});
      setImportNotice(null);
      return;
    }
    setImportOpen(true);
    setImportNotice(null);
    void loadMethods();
  };

  const runImport = async (source: 'desktop' | 'manual', method?: LoginMethodInfo) => {
    if (importBusy || dirty) return;
    const inputs = method ? methodInputs(method, values) : null;
    if (source === 'manual' && (!method || !inputs)) return;
    const controller = new AbortController();
    importAbort.current = controller;
    setImportBusy(true);
    setImportNotice(null);
    try {
      const importFn = apiExport('importCredential');
      if (!importFn) throw new Error('importCredential unavailable');
      const saved = await importFn(controller.signal, account, source === 'desktop'
        ? { source: 'desktop' }
        : { source: 'manual', methodIndex: method!.method_index, inputs: inputs ?? {} });
      if (!controller.signal.aborted) {
        setImportNotice({ ok: true, text: t('凭据已导入并保存到服务端。') });
        setValues({});
        onCredentialImported?.(saved);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setImportNotice({
          ok: false,
          text: translateWithVars(t, '导入失败：{{message}}', { message: error instanceof Error ? error.message : String(error) }),
        });
      }
    } finally {
      if (importAbort.current === controller) importAbort.current = null;
      if (!controller.signal.aborted) setImportBusy(false);
    }
  };

  const selectedMethod = methodsState.methods.find(item => String(item.method_index) === selectedIndex) ?? null;
  const selectedInputs = selectedMethod ? methodInputs(selectedMethod, values) : null;
  const dirtyBlockHint = dirty ? <p className="pa-dirty-hint" role="status">{t('概览页有未保存修改，请先保存或放弃后再执行此操作。')}</p> : null;

  return (
    <div className="pa-settings">
      {dirtyBlockHint}
      <dl className="pa-row-detail">
        <div><dt>{t('凭据')}</dt><dd>{view.kind === 'absent'
          ? t('尚未保存')
          : `${translateWithVars(t, '服务端保管 · 版本 {{version}}', { version: view.version })} · ${formatDateTime(view.updatedAtMs, i18n?.language || 'zh')}`}</dd></div>
        <div><dt>{t('邮箱')}</dt><dd>{account.display_profile?.email || '—'}</dd></div>
        <div><dt>{t('昵称')}</dt><dd>{account.display_profile?.nickname || '—'}</dd></div>
        <div><dt>{t('账号 ID')}</dt><dd><code>{account.id}</code></dd></div>
        <div><dt>{t('过期时间')}</dt><dd>{account.credential.present && typeof account.credential.expires_at_ms === 'number'
          ? formatDateTime(account.credential.expires_at_ms, i18n?.language || 'zh') : '—'}</dd></div>
      </dl>

      <section className="pa-field-group" aria-label={t('重新登录提示')}>
        <h3 style={{ margin: 0, fontSize: 13 }}>{t('重新登录提示')}</h3>
        <p className="pa-muted" style={{ margin: 0 }}>{t('续期或登录过程中会沿用当前服务端凭据版本；若上游提示会话失效，请使用「登录」重新授权。')}</p>
      </section>

      <div className="pa-login-actions">
        {account.status !== 'revoked' && account.login_session?.phase !== 'pending' && (
          <Button type="button" size="sm" variant="outline" disabled={pending || disabled || dirty} onClick={() => onLogin(account)}>{t('登录')}</Button>
        )}
        {account.status === 'active' && account.login_session?.phase !== 'pending' && (
          <Button type="button" size="sm" variant="outline" disabled={pending || disabled || dirty} onClick={() => onRenew(account)}>{t('续期')}</Button>
        )}
        {account.status !== 'revoked' && (
          <Button type="button" size="sm" variant="danger" disabled={pending || disabled || dirty} onClick={() => onRevoke(account)}>{t('撤销上游账号')}</Button>
        )}
        {onDelete && (
          <Button
            type="button"
            size="sm"
            variant="danger"
            disabled={pending || disabled || dirty}
            title={t('物理删除账号记录：销毁服务端凭据、取消进行中的登录会话，不可恢复')}
            onClick={() => onDelete(account)}
          >
            {t('删除账号')}
          </Button>
        )}
      </div>

      <div className="pa-login-actions">
        <Button type="button" size="sm" variant="outline" disabled={pending || disabled} onClick={() => onReveal()}>{t('查看凭据')}</Button>
        <Button type="button" size="sm" variant="outline" disabled={pending || disabled || dirty || importBusy} onClick={toggleImport}>
          {importOpen ? t('取消导入') : t('导入凭证')}
        </Button>
      </div>

      {importOpen && (
        <section className="pa-settings" aria-label={t('导入凭证')}>
          <div className="pa-login-actions">
            <Button type="button" size="sm" variant="outline" disabled={importBusy || dirty} onClick={() => void runImport('desktop')}>
              {importBusy ? t('导入中…') : t('从桌面客户端导入')}
            </Button>
          </div>
          {methodsState.loading ? (
            <p className="pa-muted" role="status">{t('正在加载…')}</p>
          ) : methodsState.methods.length > 0 ? (
            <>
              <label className="pa-field">
                <span>{t('选择登录方式')}</span>
                <select className="pa-input" aria-label={t('选择登录方式')} value={selectedIndex} onChange={event => { setSelectedIndex(event.target.value); setValues({}); }} disabled={importBusy}>
                  {methodsState.methods.map(method => (
                    <option key={method.method_index} value={String(method.method_index)}>{method.label}</option>
                  ))}
                </select>
              </label>
              {selectedMethod && visiblePrompts(selectedMethod, values).map(prompt => (
                prompt.options?.length ? (
                  <label className="pa-field" key={prompt.key}>
                    <span>{prompt.label}{prompt.optional ? `（${t('可选')}）` : ''}</span>
                    <select
                      className="pa-input"
                      aria-label={prompt.label}
                      value={promptValue(prompt, values)}
                      disabled={importBusy}
                      onChange={event => setValues(current => changePrompt(selectedMethod, current, prompt.key, event.target.value))}
                    >
                      <option value="">—</option>
                      {prompt.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                  </label>
                ) : (
                  <label className="pa-field" key={prompt.key}>
                    <span>{prompt.label}{prompt.optional ? `（${t('可选')}）` : ''}</span>
                    <input
                      className="pa-input"
                      type={prompt.secret ? 'password' : 'text'}
                      autoComplete="off"
                      placeholder={prompt.placeholder}
                      aria-label={prompt.label}
                      value={values[prompt.key] ?? ''}
                      disabled={importBusy}
                      onChange={event => setValues(current => changePrompt(selectedMethod, current, prompt.key, event.target.value))}
                    />
                  </label>
                )
              ))}
              <div className="pa-login-actions">
                <Button
                  type="button"
                  size="sm"
                  disabled={importBusy || dirty || !selectedMethod || !selectedInputs}
                  onClick={() => selectedMethod && void runImport('manual', selectedMethod)}
                >
                  {importBusy ? t('导入中…') : t('手动导入凭据')}
                </Button>
              </div>
            </>
          ) : (
            <p className="pa-muted">{t('该插件暂未声明可手动导入的方式，请使用「登录」或桌面客户端导入。')}</p>
          )}
          {importNotice && (importNotice.ok
            ? <p role="status">{importNotice.text}</p>
            : <p role="alert">{importNotice.text}</p>)}
        </section>
      )}
    </div>
  );
}
