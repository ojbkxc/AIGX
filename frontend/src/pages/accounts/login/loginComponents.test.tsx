import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LoginExternalLink from './LoginExternalLink';
import LoginManagedStep from './LoginManagedStep';
import LoginDiagnosticView from './LoginDiagnosticView';
import SearchableSelect from './SearchableSelect';
import SecretTextarea from './SecretTextarea';
import LoginCaptchaWidget from './LoginCaptchaWidget';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(() => { cleanup(); });

describe('Wave 2 login widgets', () => {
  it('renders external auth URL, device userCode, and noAutoOpen checkbox', () => {
    const onToggle = vi.fn();
    render(
      <LoginExternalLink
        authUrl="https://example.test/authorize"
        nextUrl="https://example.test/step2"
        userCode="ABCD-1234"
        noAutoOpen={false}
        onNoAutoOpenChange={onToggle}
      />,
    );
    expect(screen.getByText('ABCD-1234')).toBeTruthy();
    expect(screen.getByRole('button', { name: '打开授权页' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '打开下一步授权页' })).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it('prevents duplicate save clicks on LoginManagedStep', () => {
    const onSave = vi.fn();
    render(<LoginManagedStep managed={{ state: 'ready', remaining_ms: 15000, can_save: true }} onSave={onSave} />);
    const btn = screen.getByRole('button', { name: '确认并保存凭证' }) as HTMLButtonElement;
    fireEvent.click(btn);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(btn.disabled).toBe(true);
  });

  it('hides retry-save for an unconfirmed managed state, keeping only the warning', () => {
    render(<LoginManagedStep managed={{ state: 'unconfirmed', can_save: true }} onSave={vi.fn()} />);
    expect(screen.getByText('未能确认登录结果，请先检查账号列表避免重复保存')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '确认并保存凭证' })).toBeNull();
    expect(screen.queryByRole('button', { name: '重试保存' })).toBeNull();
  });

  it('expands diagnostic details on click', () => {
    render(
      <LoginDiagnosticView
        message="登录失败"
        diagnostic={{ stage: 'token_exchange', status: 502, code: 'upstream_error', summary: 'Bad gateway' }}
      />,
    );
    expect(screen.queryByText('token_exchange')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看诊断' }));
    expect(screen.getByText('token_exchange')).toBeTruthy();
    expect(screen.getByText('502')).toBeTruthy();
    expect(screen.getByText('Bad gateway')).toBeTruthy();
  });

  it('filters options inside SearchableSelect', () => {
    const onChange = vi.fn();
    const options = Array.from({ length: 10 }, (_, idx) => ({ value: `v${idx}`, label: `Region ${idx}` }));
    render(<SearchableSelect value="v0" options={options} onChange={onChange} />);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Region 9' } });
    expect(screen.getByRole('option', { name: 'Region 9' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Region 1' })).toBeNull();
  });

  it('toggles visibility in SecretTextarea', () => {
    render(<SecretTextarea value="secret-jwt" onChange={vi.fn()} />);
    const box = screen.getByDisplayValue('secret-jwt');
    expect(box.className).toContain('pa-masked-text');
    fireEvent.click(screen.getByRole('button', { name: '显示' }));
    expect(box.className).not.toContain('pa-masked-text');
  });

  it('renders external captcha button cleanly', () => {
    render(
      <LoginCaptchaWidget
        challenge={{ type: 'external', config: { url: 'https://captcha.example.test/verify' } }}
        onVerified={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: '打开人机验证页' })).toBeTruthy();
  });
});
