import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LoginPanel from './LoginPanel';
import type { SmsChallenge } from './types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, args?: { n: number }) =>
  args ? key.replace('{{n}}', String(args.n)) : key }) }));
afterEach(() => { cleanup(); vi.useRealTimers(); });

const sms: SmsChallenge = { phone: '', country_code: '', sent: false, expired: false,
  retry_after_seconds: 0, expires_in_seconds: 0, message: '',
  config: { phone_label: 'Mobile', phone_placeholder: '', country_codes: [{ value: '86', label: '+86' }],
    phone_min_length: 7, phone_max_length: 11, code_min_length: 4, code_max_length: 6,
    resend_after_seconds: 2, expires_after_seconds: 30 } };
function panel(receipt: SmsChallenge, step = vi.fn(), smsReceipt = 0) {
  return <LoginPanel accountId="account" smsReceipt={smsReceipt} state={{ kind: 'idle' }} disabled={false}
    session={{ id: 'session', kind: 'login', phase: 'pending', expected_revision: 1, expected_generation: 1,
      created_at_ms: 1, expires_at_ms: 9999999999999, failure_code: null,
      challenge: { kind: 'sms', instructions: 'SMS', sms: receipt } }}
    onStep={step} onStart={vi.fn()} onImport={vi.fn()} onClose={vi.fn()} onCancel={vi.fn()} />;
}
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const input = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const sent = { ...sms, sent: true, phone: '1234567', country_code: '86', retry_after_seconds: 2, expires_in_seconds: 4 };

describe('account SMS login', () => {
  it('uses the plugin phone and country criteria before allowing the first manual send', () => {
    const step = vi.fn(); render(panel(sms, step));
    for (const value of ['12345', '1234abc']) {
      fireEvent.change(input('Mobile'), { target: { value } });
      expect(button('发送验证码').disabled).toBe(true);
    }
    fireEvent.change(input('Mobile'), { target: { value: '1234567' } });
    fireEvent.click(button('发送验证码'));
    expect(step).toHaveBeenCalledWith('account', 'sms_send', { phone: '1234567', country_code: '86' });
  });
  it('resends only on click after cooldown, retaining the confirmed number; every new receipt restarts the clock', () => {
    vi.useFakeTimers(); const step = vi.fn();
    const { rerender } = render(panel(sent, step));
    expect(input('Mobile').disabled).toBe(true);
    expect(button('2s 后重发').disabled).toBe(true);
    act(() => vi.advanceTimersByTime(1000));
    expect(button('1s 后重发').disabled).toBe(true);
    fireEvent.change(input('验证码'), { target: { value: '1234' } });
    rerender(panel({ ...sent }, step));
    expect(button('1s 后重发').disabled).toBe(true);
    expect(input('验证码').value).toBe('1234');
    act(() => vi.advanceTimersByTime(1000));
    expect(step).not.toHaveBeenCalled();
    fireEvent.click(button('发送验证码'));
    expect(step).toHaveBeenCalledWith('account', 'sms_send', { phone: '1234567', country_code: '86' });
    rerender(panel({ ...sent }, step, 1));
    expect(button('2s 后重发').disabled).toBe(true);
    expect(step).toHaveBeenCalledTimes(1);
  });
  it('validates code length/digits, clears submitted codes, and blocks verification after expiry', () => {
    vi.useFakeTimers(); const step = vi.fn(); render(panel(sent, step));
    for (const value of ['123', '12a4']) {
      fireEvent.change(input('验证码'), { target: { value } });
      expect(button('验证登录').disabled).toBe(true);
    }
    fireEvent.change(input('验证码'), { target: { value: '1234' } });
    fireEvent.click(button('验证登录'));
    expect(step).toHaveBeenCalledWith('account', 'sms_verify', { code: '1234' });
    expect(input('验证码').value).toBe('');
    act(() => vi.advanceTimersByTime(4000));
    expect(screen.getByText('验证码已过期，请重新获取')).toBeTruthy();
    expect(button('验证登录').disabled).toBe(true);
    expect(input('验证码').disabled).toBe(true);
    expect(button('发送验证码').disabled).toBe(false);
    expect(step).toHaveBeenCalledTimes(1);
  });
});
