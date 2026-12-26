import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LoginPanel from './LoginPanel';
import type { LoginChallenge, Session, SessionPhase } from './types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(() => { cleanup(); vi.useRealTimers(); });

const session = (challenge: LoginChallenge, phase: SessionPhase = 'pending'): Session => ({
  id: 'synthetic-session', kind: 'login', phase, expected_revision: 1, expected_generation: 1,
  created_at_ms: 1, expires_at_ms: 9999999999999, failure_code: null, challenge,
});
function view(s: Session, step = vi.fn()) {
  return <LoginPanel accountId="synthetic" state={{ kind: 'idle' }} session={s} disabled={false}
    onStep={step} onStart={vi.fn()} onImport={vi.fn()} onClose={vi.fn()} onCancel={vi.fn()} />;
}
describe('account authorization challenges', () => {
  it('retries failed discovery only by explicit click without starting or recreating an account', () => {
    const retry = vi.fn(), start = vi.fn(), importer = vi.fn();
    render(<LoginPanel accountId="synthetic" state={{kind:'error',accountId:'synthetic', message:'offline'}}
      session={null} disabled={false} onRetryDiscovery={retry} onStart={start} onImport={importer}
      onStep={vi.fn()} onClose={vi.fn()} onCancel={vi.fn()} />);
    expect(retry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:'重试'}));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    expect(importer).not.toHaveBeenCalled();
  });
  it('renders a scannable QR code from qr.text when no image/svg is supplied', () => {
    render(view(session({ kind: 'qr', instructions: 'Scan to sign in', qr: { text: 'https://login.example.test/qr?t=abc123' } })));
    const svg = document.querySelector('.pa-qr-box svg');
    expect(svg).not.toBeNull();
    // 无位图/矢量图源时不应回退到破图 <img>
    expect(document.querySelector('.pa-qr-box img')).toBeNull();
  });

  it('shows device hints as text and only polls on manual action after the delay', () => {
    vi.useFakeTimers();
    const step = vi.fn();
    render(view(session({ kind: 'awaiting_authorization', instructions: 'Use demo code <b>ABCD</b>', poll_after_ms: 1000 }), step));
    expect(screen.getByText(/<b>ABCD<\/b>/).tagName).toBe('P');
    const poll = screen.getByRole('button', { name: '继续检查' }) as HTMLButtonElement;
    expect(poll.disabled).toBe(true);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(step).not.toHaveBeenCalled();
    fireEvent.click(poll);
    expect(step).toHaveBeenCalledWith('synthetic', 'poll', {});
    expect(poll.disabled).toBe(true);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(step).toHaveBeenCalledTimes(1);
  });
  it.each(['fixture-code', 'https://client.example.test/cb?code=fixture'])('forwards either callback representation only when submitted', value => {
    const step = vi.fn();
    const { rerender } = render(view(session({ kind: 'awaiting_callback', instructions: 'Callback required' }), step));
    const input = screen.getByLabelText('按插件提示粘贴回调地址或授权码') as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value } });
    expect(step).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '提交回调信息' }));
    expect(step).toHaveBeenCalledWith('synthetic', 'callback', {}, value);
    rerender(view(session({ kind: 'awaiting_callback', instructions: 'Callback required' }, 'expired'), step));
    expect(screen.getByRole('status').textContent).toBe('已过期');
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByLabelText('按插件提示粘贴回调地址或授权码')).toBeNull();
  });
  it('requires declared form inputs and clears them when a different session replaces it', () => {
    const step = vi.fn();
    const s = session({ kind: 'form', instructions: 'Enter field', fields: [{ name: 'answer', label: 'Answer', secret: true, required: true }] });
    const { rerender } = render(view(s, step));
    const submit = screen.getByRole('button', { name: '提交' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Answer/), { target: { value: 'fixture' } });
    fireEvent.click(submit);
    expect(step).toHaveBeenCalledWith('synthetic', 'submit', { answer: 'fixture' });
    rerender(view({ ...s, id: 'other-synthetic-session' }, step));
    expect((screen.getByLabelText(/Answer/) as HTMLInputElement).value).toBe('');
  });
});
