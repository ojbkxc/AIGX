import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LoginPanel from './LoginPanel';
import { discoverLoginMethods } from './api';

vi.mock('../../api/auth-session', () => ({ authHeaders: () => ({}), handleUnauthorized: vi.fn() }));
import { isLoginMethod, type LoginMethodInfo, type Session } from './types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string) => value }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const accountId = '00000000-0000-4000-8000-000000000017';
const field = { key: 'text', label: 'Synthetic input', placeholder: '', secret: true, optional: false };
function panel(methods: LoginMethodInfo[], session: Session | null = null) {
  const handlers = { onStart: vi.fn(), onImport: vi.fn(), onStep: vi.fn(), onCancel: vi.fn(), onClose: vi.fn() };
  render(<LoginPanel accountId={accountId} state={{ kind: 'picking', accountId, revision: 3, generation: 2, methods }}
    session={session} disabled={false} {...handlers} />);
  return handlers;
}

describe('isolated account-login contract (synthetic declarations, no upstream calls)', () => {
  it('discovers methods for the exact account with one GET and no credential-bearing body', async () => {
    const declared = [{ method_index: 7, kind: 'api', label: 'Fixture import' }];
    const fetcher = vi.fn(async (_path: string, _init: RequestInit) =>
      new Response(JSON.stringify({ success: true, data: { methods: declared } })));
    vi.stubGlobal('fetch', fetcher);
    await discoverLoginMethods(new AbortController().signal, accountId, 'en');
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [path, init] = fetcher.mock.calls[0];
    expect(path).toBe(`/api/plugins/provider-accounts/${accountId}/login-methods?locale=en`);
    expect(init.method).toBe('GET');
    expect(init.body).toBeUndefined();
  });

  it('requires an explicit action, preserves non-contiguous indexes, and never carries fields to another method', () => {
    const imported: LoginMethodInfo = { kind: 'api', method_index: 7, label: 'Import fixture', prompts: [field] };
    const browser: LoginMethodInfo = { kind: 'oauth', method_index: 3, label: 'Browser fixture' };
    const handlers = panel([imported, browser]);
    const selector = screen.getByRole('combobox', { name: '登录方式' });
    fireEvent.change(selector, { target: { value: '7' } });
    const secret = screen.getByLabelText(/Synthetic input/);
    expect(secret.getAttribute('type')).toBe('password');
    fireEvent.change(secret, { target: { value: 'dummy-fixture' } });
    fireEvent.change(selector, { target: { value: '3' } });
    expect(screen.queryByLabelText(/Synthetic input/)).toBeNull();
    expect(handlers.onImport).not.toHaveBeenCalled();
    expect(handlers.onStart).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '开始登录' }));
    expect(handlers.onStart).toHaveBeenCalledWith(accountId, browser, {});
  });

  it('never renders a sensitive input for a method the host has marked unavailable', () => {
    const method: LoginMethodInfo = {
      kind: 'api', method_index: 8, label: 'Unavailable fixture',
      unavailable_reason: 'Host does not support this method', prompts: [field],
    };
    const handlers = panel([method]);
    expect(screen.queryByLabelText(/Synthetic input/)).toBeNull();
    expect(screen.getByText('Host does not support this method')).toBeTruthy();
    expect(handlers.onImport).not.toHaveBeenCalled();
    expect(handlers.onStart).not.toHaveBeenCalled();
  });

  it.each(['oauth', 'api', 'desktop', 'sms'] as const)('accepts the declared %s wire kind, not an inferred provider kind', kind => {
    const sms = {
      phone_label: 'Phone', phone_placeholder: '', country_codes: [{ value: '86', label: '+86' }],
      phone_min_length: 7, phone_max_length: 12, code_min_length: 4, code_max_length: 8,
      resend_after_seconds: 30, expires_after_seconds: 120,
    };
    const declaration = { method_index: 9, kind, label: 'Fixture method' };
    expect(isLoginMethod({ ...declaration, ...(kind === 'sms' ? { sms } : {}) })).toBe(true);
    if (kind === 'sms') expect(isLoginMethod(declaration)).toBe(false);
    expect(isLoginMethod({ method_index: 9, kind: 'fictional', label: 'Fixture method' })).toBe(false);
  });

  it('does not poll, submit, or cancel when a manual form arrives; submits only named fields on request', () => {
    const handlers = panel([], {
      id: '00000000-0000-4000-8000-000000000018', kind: 'login', phase: 'pending', expected_revision: 3,
      expected_generation: 2, created_at_ms: 100, expires_at_ms: 200, failure_code: null,
      challenge: { kind: 'form', instructions: 'Synthetic challenge', fields: [
        { name: 'answer', label: 'Fixture response', secret: true, required: true },
      ] },
    });
    expect(handlers.onStep).not.toHaveBeenCalled();
    expect(handlers.onCancel).not.toHaveBeenCalled();
    const answer = screen.getByLabelText(/Fixture response/);
    expect(answer.getAttribute('type')).toBe('password');
    fireEvent.change(answer, { target: { value: 'test-only-answer' } });
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    expect(handlers.onStep).toHaveBeenCalledTimes(1);
    expect(handlers.onStep).toHaveBeenCalledWith(accountId, 'submit', { answer: 'test-only-answer' });
  });
});
