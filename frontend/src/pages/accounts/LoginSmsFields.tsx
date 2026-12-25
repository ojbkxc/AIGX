import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import type { SmsChallenge, SmsConfig } from './types';
import LoginCaptchaWidget from './login/LoginCaptchaWidget';
import SearchableSelect from './login/SearchableSelect';

const validDigits = (value: string, min: number, max: number) =>
  /^[0-9]+$/.test(value) && value.length >= min && value.length <= max;

export function SmsPreStartForm({
  config,
  disabled,
  onSend,
}: {
  config: SmsConfig;
  disabled: boolean;
  onSend: (values: Record<string, string>, captcha?: Record<string, unknown>) => void;
}) {
  const { t } = useTranslation();
  const [phone, setPhone] = useState('');
  const [country, setCountry] = useState(config.country_codes[0]?.value || '');
  const [remark, setRemark] = useState('');
  const [captchaToken, setCaptchaToken] = useState<Record<string, unknown> | undefined>(undefined);

  const number = phone.trim();
  const needsCaptcha = !!config.challenge && config.challenge.type !== 'external';
  const canSend = !disabled
    && validDigits(number, config.phone_min_length, config.phone_max_length)
    && (config.country_codes.length ? config.country_codes.some(item => item.value === country) : !country)
    && (!needsCaptcha || !!captchaToken);

  return (
    <div className="pa-field-group">
      <p>{t('以下短信输入只发送到 AIGX 服务端，不会显示在日志或浏览器存储中。')}</p>
      {config.country_codes.length > 0 && (
        <label className="pa-field">
          <span>{t('国家/地区区号')}</span>
          {config.country_codes.length > 1 ? (
            <SearchableSelect
              value={country}
              options={config.country_codes}
              disabled={disabled}
              onChange={setCountry}
            />
          ) : (
            <select
              className="pa-input"
              value={country}
              disabled={disabled}
              onChange={event => setCountry(event.currentTarget.value)}
            >
              {config.country_codes.map(item => (
                <option key={item.value} value={item.value}>{item.label}</option>
              ))}
            </select>
          )}
        </label>
      )}
      <label className="pa-field">
        <span>{config.phone_label}</span>
        <input
          className="pa-input"
          type="tel"
          inputMode="numeric"
          autoComplete="off"
          maxLength={config.phone_max_length}
          placeholder={config.phone_placeholder}
          value={phone}
          disabled={disabled}
          onChange={event => setPhone(event.currentTarget.value)}
        />
      </label>
      <label className="pa-field">
        <span>{t('备注名（可选）')}</span>
        <input
          className="pa-input"
          type="text"
          maxLength={64}
          autoComplete="off"
          value={remark}
          disabled={disabled}
          onChange={event => setRemark(event.currentTarget.value)}
        />
      </label>
      {config.challenge && (
        <LoginCaptchaWidget
          challenge={config.challenge}
          disabled={disabled}
          onVerified={payload => setCaptchaToken(payload)}
        />
      )}
      <Button
        size="sm"
        disabled={!canSend}
        onClick={() => {
          if (!canSend) return;
          const values: Record<string, string> = { phone: number, country_code: country };
          if (remark.trim()) values.label = remark.trim();
          onSend(values, captchaToken);
        }}
      >
        {t('发送验证码')}
      </Button>
    </div>
  );
}

export default function LoginSmsFields({ sms, disabled, onStep }: {
  sms: SmsChallenge;
  disabled: boolean;
  onStep: (
    action: 'sms_send' | 'sms_verify' | 'sms_change_phone',
    values: Record<string, string>,
    captcha?: Record<string, unknown>,
  ) => void;
}) {
  const { t } = useTranslation();
  const { config } = sms;
  const [phone, setPhone] = useState(sms.phone);
  const [country, setCountry] = useState(sms.country_code || config.country_codes[0]?.value || '');
  const [code, setCode] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [captchaToken, setCaptchaToken] = useState<Record<string, unknown> | undefined>(undefined);

  // The server owns both deadlines. The display timer cannot send an SMS or
  // verify a code; a new receipt (including a resend to the same phone) resets it.
  useEffect(() => {
    setElapsed(0);
    setCode('');
    setCaptchaToken(undefined);
    if (!sms.sent) return;
    const start = Date.now();
    const max = Math.max(sms.retry_after_seconds, sms.expires_in_seconds);
    if (max <= 0) return;
    const timer = window.setInterval(() => {
      const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
      setElapsed(seconds);
      if (seconds >= max) window.clearInterval(timer);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [sms.sent, sms.phone, sms.country_code, sms.expired, sms.retry_after_seconds, sms.expires_in_seconds, sms.challenge]);

  const activeChallenge = sms.challenge ?? (!sms.sent ? config.challenge : undefined);
  const needsCaptcha = !!activeChallenge && activeChallenge.type !== 'external';
  const number = sms.sent ? sms.phone : phone.trim();
  const prefix = sms.sent ? sms.country_code : country;
  const wait = Math.max(0, sms.retry_after_seconds - elapsed);
  const expired = sms.expired || (sms.sent && elapsed >= sms.expires_in_seconds);
  const canSend = !disabled && wait === 0 && (!needsCaptcha || !!captchaToken)
    && validDigits(number, config.phone_min_length, config.phone_max_length)
    && (config.country_codes.length ? config.country_codes.some(item => item.value === prefix) : !prefix);
  const canVerify = !disabled && sms.sent && !expired && (!needsCaptcha || !!captchaToken)
    && validDigits(code.trim(), config.code_min_length, config.code_max_length);

  return (
    <div className="pa-field-group">
      <p>{t('以下短信输入只发送到 AIGX 服务端，不会显示在日志或浏览器存储中。')}</p>
      {sms.message && <p className="pa-wrap" role="alert">{sms.message}</p>}
      {config.country_codes.length > 0 && (
        <label className="pa-field">
          <span>{t('国家/地区区号')}</span>
          {config.country_codes.length > 1 && !sms.sent ? (
            <SearchableSelect
              value={prefix}
              options={config.country_codes}
              disabled={disabled || sms.sent}
              onChange={setCountry}
            />
          ) : (
            <select
              className="pa-input"
              value={prefix}
              disabled={disabled || sms.sent}
              onChange={event => setCountry(event.currentTarget.value)}
            >
              {config.country_codes.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          )}
        </label>
      )}
      <label className="pa-field">
        <span>{config.phone_label}</span>
        <input
          className="pa-input"
          type="tel"
          inputMode="numeric"
          autoComplete="off"
          maxLength={config.phone_max_length}
          placeholder={config.phone_placeholder}
          value={sms.sent ? sms.phone : phone}
          disabled={disabled || sms.sent}
          onChange={event => setPhone(event.currentTarget.value)}
        />
      </label>
      {activeChallenge && (
        <LoginCaptchaWidget
          challenge={activeChallenge}
          disabled={disabled}
          onVerified={payload => setCaptchaToken(payload)}
        />
      )}
      <div className="pa-login-actions">
        <Button size="sm" disabled={!canSend} onClick={() => {
          if (!canSend) return;
          setCode('');
          onStep('sms_send', { phone: number, country_code: prefix }, captchaToken);
        }}>
          {wait > 0 ? t('{{n}}s 后重发', { n: wait }) : t('发送验证码')}
        </Button>
        {sms.sent && (
          <Button size="sm" variant="ghost" disabled={disabled} onClick={() => {
            setCode('');
            setPhone('');
            onStep('sms_change_phone', {});
          }}>
            {t('更换手机号')}
          </Button>
        )}
      </div>
      {sms.sent && (
        <>
          <p role="status">
            {expired
              ? t('验证码已过期，请重新获取')
              : t('验证码已发送，请查收短信。')}
          </p>
          <label className="pa-field">
            <span>{t('验证码')}</span>
            <input
              className="pa-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={config.code_max_length}
              value={expired ? '' : code}
              disabled={disabled || expired}
              onChange={event => setCode(event.currentTarget.value)}
            />
          </label>
          <Button size="sm" disabled={!canVerify} onClick={() => {
            if (!canVerify) return;
            const value = code.trim();
            setCode('');
            onStep('sms_verify', { code: value }, captchaToken);
          }}>
            {t('验证登录')}
          </Button>
        </>
      )}
    </div>
  );
}
