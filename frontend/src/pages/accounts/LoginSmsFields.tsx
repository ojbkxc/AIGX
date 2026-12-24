import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import Button from '../../components/ui/Button';
import type { SmsChallenge } from './types';

const validDigits = (value: string, min: number, max: number) =>
  /^[0-9]+$/.test(value) && value.length >= min && value.length <= max;

export default function LoginSmsFields({ sms, disabled, onStep }: {
  sms: SmsChallenge;
  disabled: boolean;
  onStep: (action: 'sms_send' | 'sms_verify', values: Record<string, string>) => void;
}) {
  const { t } = useTranslation();
  const { config } = sms;
  const [phone, setPhone] = useState(sms.phone);
  const [country, setCountry] = useState(sms.country_code || config.country_codes[0]?.value || '');
  const [code, setCode] = useState('');
  const [elapsed, setElapsed] = useState(0);
  // The server owns both deadlines. The display timer cannot send an SMS or
  // verify a code; a new receipt (including a resend to the same phone) resets it.
  useEffect(() => {
    setElapsed(0);
    setCode('');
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
  }, [sms.sent, sms.phone, sms.country_code, sms.expired, sms.retry_after_seconds, sms.expires_in_seconds]);
  const number = sms.sent ? sms.phone : phone.trim();
  const prefix = sms.sent ? sms.country_code : country;
  const wait = Math.max(0, sms.retry_after_seconds - elapsed);
  const expired = sms.expired || (sms.sent && elapsed >= sms.expires_in_seconds);
  const canSend = !disabled && wait === 0 && validDigits(number, config.phone_min_length, config.phone_max_length)
    && (config.country_codes.length ? config.country_codes.some(item => item.value === prefix) : !prefix);
  const canVerify = !disabled && sms.sent && !expired && validDigits(code.trim(), config.code_min_length, config.code_max_length);
  return (
    <div className="pa-field-group">
      <p>{t('以下短信输入只发送到 AIGX 服务端，不会显示在日志或浏览器存储中。')}</p>
      {sms.message && <p className="pa-wrap">{sms.message}</p>}
      {config.country_codes.length > 0 && (
        <label className="pa-field">
          <span>{t('国家/地区区号')}</span>
          <select className="pa-input" value={prefix} disabled={disabled || sms.sent}
            onChange={event => setCountry(event.currentTarget.value)}>
            {config.country_codes.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </label>
      )}
      <label className="pa-field">
        <span>{config.phone_label}</span>
        <input className="pa-input" type="tel" inputMode="numeric" autoComplete="off" maxLength={config.phone_max_length}
          placeholder={config.phone_placeholder} value={sms.sent ? sms.phone : phone} disabled={disabled || sms.sent}
          onChange={event => setPhone(event.currentTarget.value)} />
      </label>
      <Button size="sm" disabled={!canSend} onClick={() => {
        if (!canSend) return;
        setCode('');
        onStep('sms_send', { phone: number, country_code: prefix });
      }}>{wait > 0 ? t('{{n}}s 后重发', { n: wait }) : t('发送验证码')}</Button>
      {sms.sent && <>
        <p role="status">{expired ? t('验证码已过期，请重新获取') : t('验证码已发送，请查收短信。')}</p>
        <label className="pa-field">
          <span>{t('验证码')}</span>
          <input className="pa-input" inputMode="numeric" autoComplete="one-time-code" maxLength={config.code_max_length}
            value={expired ? '' : code} disabled={disabled || expired} onChange={event => setCode(event.currentTarget.value)} />
        </label>
        <Button size="sm" disabled={!canVerify} onClick={() => {
          if (!canVerify) return;
          const value = code.trim();
          setCode('');
          onStep('sms_verify', { code: value });
        }}>{t('验证登录')}</Button>
      </>}
    </div>
  );
}
