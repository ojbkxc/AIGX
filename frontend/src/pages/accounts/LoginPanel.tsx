import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import Select from '../../components/ui/Select';
import type { LoginField, LoginMethodInfo, LoginPromptValues, Session } from './types';
import './accounts.css';

export type LoginPanelState =
  | { kind: 'idle' }
  | { kind: 'discovering'; accountId: string }
  | { kind: 'picking'; accountId: string; revision: number; generation: number; methods: LoginMethodInfo[] }
  | { kind: 'error'; accountId: string; message: string };

/**
 * 登录方式选择 + 登录挑战面板（AIGX 对齐 A2A v3.7.4 的交互口径）。
 *
 * 安全口径与既有 `PluginProviderAccounts.tsx` 一致：挑战提示只当纯文本渲染，
 * 不执行插件 HTML / 脚本；短信与敏感输入只发送到 AIGX 服务端。
 */
export default function LoginPanel({
  accountId, state, session, disabled,
  onStart, onImport, onStep, onCancel, onClose,
}: {
  accountId: string;
  state: LoginPanelState;
  session: Session | null;
  disabled: boolean;
  onStart: (accountId: string, method: LoginMethodInfo, inputs: Record<string, string>) => void;
  onImport: (accountId: string, method: LoginMethodInfo, inputs: Record<string, string>) => void;
  onStep: (accountId: string, action: 'submit' | 'poll' | 'callback' | 'sms_send' | 'sms_verify', values: Record<string, string>, callbackUrl?: string) => void;
  onCancel: (accountId: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  if (session) {
    return (
      <ChallengeBox
        session={session}
        disabled={disabled}
        onStep={(action, values) => onStep(accountId, action, values)}
        onCallback={url => onStep(accountId, 'callback', {}, url)}
        onCancel={() => onCancel(accountId)}
      />
    );
  }
  if (state.kind === 'idle') return null;
  if (state.kind === 'discovering') return <p role="status" className="pa-login-hint">{t('正在读取登录方式…')}</p>;
  if (state.kind === 'error') {
    return (
      <section className="pa-login-panel-inner" aria-label={t('登录')}>
        <p role="alert">{state.message}</p>
        <Button size="sm" variant="ghost" onClick={onClose}>{t('关闭')}</Button>
      </section>
    );
  }
  return (
    <MethodPicker
      accountId={accountId}
      methods={state.methods}
      disabled={disabled}
      onStart={onStart}
      onImport={onImport}
      onClose={onClose}
    />
  );
}

function MethodPicker({ accountId, methods, disabled, onStart, onImport, onClose }: {
  accountId: string;
  methods: LoginMethodInfo[];
  disabled: boolean;
  onStart: (accountId: string, method: LoginMethodInfo, inputs: Record<string, string>) => void;
  onImport: (accountId: string, method: LoginMethodInfo, inputs: Record<string, string>) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [selectedIndex, setSelectedIndex] = useState(String(methods[0]?.method_index ?? ''));
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const selected = methods.find(method => String(method.method_index) === selectedIndex) ?? methods[0];
  useEffect(() => { setInputs({}); }, [selectedIndex]);
  if (!selected) return null;
  const prompts = selected.prompts ?? [];
  const unavailable = selected.unavailable_reason;
  const collect = () => {
    const payload: Record<string, string> = {};
    for (const prompt of prompts) {
      const value = inputs[prompt.key] ?? prompt.default ?? prompt.options?.[0]?.value ?? '';
      if (value !== '') payload[prompt.key] = value;
    }
    return payload;
  };
  return (
    <section className="pa-login-panel-inner" aria-label={t('选择登录方式')}>
      <Select label={t('登录方式')} value={selectedIndex} disabled={disabled}
        onChange={event => setSelectedIndex(event.target.value)}>
        {methods.map(method => (
          <option key={method.method_index} value={String(method.method_index)}>
            {method.label}{method.unavailable_reason ? ` · ${t('不可用')}` : ''}
          </option>
        ))}
      </Select>
      {selected.instructions && <p className="pa-wrap">{selected.instructions}</p>}
      {unavailable && <p role="alert">{unavailable}</p>}
      {prompts.map(prompt => {
        const id = `pa-method-${accountId}-${selected.method_index}-${prompt.key}`;
        return (
          <label key={prompt.key} htmlFor={id} className="pa-field">
            <span>
              {prompt.label}{prompt.optional ? ` · ${t('可选')}` : ''}{prompt.secret ? ` · ${t('敏感输入')}` : ''}
            </span>
            {prompt.options && prompt.options.length > 0 ? (
              <select id={id} className="pa-input" disabled={disabled}
                value={inputs[prompt.key] ?? prompt.default ?? prompt.options[0].value}
                onChange={event => setInputs(current => ({ ...current, [prompt.key]: event.target.value }))}>
                {prompt.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            ) : (
              <input id={id} className="pa-input" type={prompt.secret ? 'password' : 'text'} autoComplete="off"
                placeholder={prompt.placeholder} value={inputs[prompt.key] ?? prompt.default ?? ''} disabled={disabled}
                onChange={event => setInputs(current => ({ ...current, [prompt.key]: event.target.value }))} />
            )}
          </label>
        );
      })}
      <div className="pa-login-actions">
        {(selected.kind === 'oauth' || selected.kind === 'sms') && (
          <Button size="sm" disabled={disabled || !!unavailable} onClick={() => onStart(accountId, selected, collect())}>
            {t('开始登录')}
          </Button>
        )}
        {(selected.kind === 'api' || selected.kind === 'desktop') && (
          <Button size="sm" disabled={disabled || !!unavailable} onClick={() => onImport(accountId, selected, collect())}>
            {t('导入凭据')}
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={disabled} onClick={onClose}>{t('关闭')}</Button>
      </div>
    </section>
  );
}

function ChallengeBox({ session, disabled, onStep, onCallback, onCancel }: {
  session: Session;
  disabled: boolean;
  onStep: (action: 'submit' | 'poll' | 'sms_send' | 'sms_verify', values: Record<string, string>) => void;
  onCallback: (callbackUrl: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [values, setValues] = useState<LoginPromptValues>({});
  const [callbackUrl, setCallbackUrl] = useState('');
  const [smsPhone, setSmsPhone] = useState('');
  const [smsCountry, setSmsCountry] = useState('');
  const [smsCode, setSmsCode] = useState('');
  const fields = session.challenge.fields ?? [];
  const fieldSignature = fields.map((field: LoginField) => `${field.name}:${(field.options ?? []).map(option => option.value).join(',')}`).join('|');
  const sms = session.challenge.kind === 'sms' ? session.challenge.sms : undefined;
  const smsSignature = sms ? `${sms.sent}:${sms.phone}:${sms.country_code}:${sms.expired}` : '';
  const smsDefaultPhone = sms?.phone ?? '';
  const smsDefaultCountry = sms?.country_code ?? sms?.config.country_codes[0]?.value ?? '';
  useEffect(() => {
    setValues({});
    setCallbackUrl('');
    setSmsPhone(smsDefaultPhone);
    setSmsCountry(smsDefaultCountry);
    setSmsCode('');
  }, [session.id, session.phase, session.challenge.kind, session.challenge.instructions, fieldSignature, smsSignature, smsDefaultPhone, smsDefaultCountry]);
  const submit = () => {
    const payload: Record<string, string> = {};
    for (const field of fields) {
      if (field.options && field.options.length > 0) payload[field.name] = values[field.name] ?? field.options[0].value;
      else if (values[field.name] !== undefined) payload[field.name] = values[field.name];
    }
    onStep('submit', payload);
  };
  return (
    <section className="pa-login-panel-inner" aria-label={t('登录提示')}>
      <p role="status">{session.kind === 'renewal' ? t('续期') : t('授权登录')} · {t('等待处理')}</p>
      <p>{t('以下内容为服务端返回的纯文本提示，页面不会执行插件 HTML 或脚本，也不会自动处理挑战。')}</p>
      <p className="pa-wrap">{session.challenge.instructions}</p>
      {sms && (
        <div className="pa-field-group">
          <p>{t('以下短信输入只发送到 AIGX 服务端，不会显示在日志或浏览器存储中。')}</p>
          {sms.message !== '' && <p className="pa-wrap">{sms.message}</p>}
          {(!sms.sent || sms.expired) ? (
            <>
              {sms.config.country_codes.length > 0 && (
                <label className="pa-field">
                  <span>{t('国家/地区区号')}</span>
                  <select className="pa-input" value={smsCountry} disabled={disabled} onChange={event => setSmsCountry(event.target.value)}>
                    {sms.config.country_codes.map(code => <option key={code.value} value={code.value}>{code.label}</option>)}
                  </select>
                </label>
              )}
              <label className="pa-field">
                <span>{sms.config.phone_label}</span>
                <input className="pa-input" type="tel" inputMode="numeric" autoComplete="off"
                  placeholder={sms.config.phone_placeholder} value={smsPhone} disabled={disabled}
                  onChange={event => setSmsPhone(event.target.value)} />
              </label>
              <Button size="sm" disabled={disabled || smsPhone.trim() === ''}
                onClick={() => onStep('sms_send', { phone: smsPhone.trim(), country_code: smsCountry })}>
                {t('发送验证码')}
              </Button>
            </>
          ) : (
            <>
              <p>{t('手机号')}：{sms.phone}</p>
              <p>{t('验证码已发送，可在倒计时结束后重试。')} {sms.retry_after_seconds}s</p>
              <label className="pa-field">
                <span>{t('验证码')}</span>
                <input className="pa-input" type="text" inputMode="numeric" autoComplete="one-time-code"
                  value={smsCode} disabled={disabled} onChange={event => setSmsCode(event.target.value)} />
              </label>
              <Button size="sm" disabled={disabled || smsCode.trim() === ''}
                onClick={() => onStep('sms_verify', { code: smsCode.trim() })}>
                {t('验证登录')}
              </Button>
            </>
          )}
        </div>
      )}
      {!sms && fields.length > 0 && (
        <div className="pa-field-group">
          <p>{t('填写插件需要的手动输入；页面只发送到 AIGX 服务端，不会执行插件 HTML 或脚本。')}</p>
          {fields.map(field => (
            <label key={field.name} className="pa-field">
              <span>{field.label} ({field.name}){field.secret ? ` · ${t('敏感输入')}` : ''}{field.required ? ` · ${t('必填')}` : ''}</span>
              {field.options && field.options.length > 0 ? (
                <select className="pa-input" value={values[field.name] ?? field.options[0].value} disabled={disabled}
                  onChange={event => setValues(current => ({ ...current, [field.name]: event.target.value }))}>
                  {field.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              ) : (
                <input className="pa-input" type={field.secret ? 'password' : 'text'} autoComplete="off"
                  value={values[field.name] ?? ''} disabled={disabled}
                  onChange={event => setValues(current => ({ ...current, [field.name]: event.target.value }))} />
              )}
            </label>
          ))}
          <Button size="sm" disabled={disabled} onClick={submit}>{t('提交')}</Button>
        </div>
      )}
      {!sms && session.challenge.kind === 'awaiting_callback' && (
        <div className="pa-field-group">
          <label className="pa-field">
            <span>{t('远程部署：登录完成后把地址栏回调地址粘到这里')}</span>
            <input className="pa-input" type="url" autoComplete="off" value={callbackUrl} disabled={disabled}
              onChange={event => setCallbackUrl(event.target.value)} />
          </label>
          <Button size="sm" disabled={disabled || callbackUrl.trim() === ''} onClick={() => onCallback(callbackUrl.trim())}>
            {t('提交回调地址')}
          </Button>
        </div>
      )}
      <div className="pa-login-actions">
        {!sms && <Button size="sm" variant="outline" disabled={disabled} onClick={() => onStep('poll', {})}>{t('继续检查')}</Button>}
        <Button size="sm" variant="ghost" disabled={disabled} onClick={onCancel}>{t('取消登录')}</Button>
      </div>
    </section>
  );
}

