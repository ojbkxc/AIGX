import React, { useState, useRef, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { SUPPORTED_LANGS, setLanguage } from '../i18n';
import { Eye, EyeOff } from 'lucide-react';
import { api } from '../api';
import { cycleTheme } from '../lib/theme';
import { setString, remove } from '../lib/storage';
import { STORAGE_KEYS } from '../lib/storage-keys';
import { useAltcha } from '../hooks/useAltcha';
import { useBranding } from '../hooks/useBranding';
import AltchaWidget from '../components/AltchaWidget';
import TurnstileWidget from '../components/TurnstileWidget';

const { AUTH } = STORAGE_KEYS;

/**
 * 把登录接口的错误统一成用户能读懂的中文。
 *
 * 后端不同失败形态给出的消息不一致（401 可能带 "账号或密码错误"，
 * 也可能是拦截器抛的 "Unauthorized"、网络层的 "网络连接失败"、
 * 限流的 429 等），直接透传会让用户看到英文或技术术语。
 */
function friendlyLoginError(err: unknown, t: (k: string) => string): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const status = (err as { status?: number } | null)?.status;
  if (status === 401 || raw === 'Unauthorized' || /invalid credentials/i.test(raw)) {
    return t('账号或密码错误，请检查后重试');
  }
  if (status === 403) {
    return t('该账号已被禁用或没有登录权限');
  }
  if (status === 429 || /频繁|too many/i.test(raw)) {
    return t('尝试过于频繁，请稍后再试');
  }
  if (/网络连接失败|Failed to fetch|NetworkError/i.test(raw)) {
    return t('网络连接失败，请检查网络后重试');
  }
  return raw || t('登录失败，请稍后重试');
}

export default function Login(): JSX.Element {
  const { t, i18n } = useTranslation();
  const branding = useBranding();
  const [email, setEmail] = useState<string>('');
  const [password, setPassword] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [success, setSuccess] = useState<string>('');
  const [loading, setLoading] = useState(false);
  // 密码明文切换（登录/重置两处共用）
  const [showPassword, setShowPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const navigate = useNavigate();
  const location = useLocation();
  const registeredHandled = useRef(false);

  // 登录方式：password | code（邮箱验证码）
  const [loginMode, setLoginMode] = useState<'password' | 'code'>('password');
  const [code, setCode] = useState('');
  const [codeSending, setCodeSending] = useState(false);
  const [codeCountdown, setCodeCountdown] = useState(0);
  const codeTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // 忘记密码模态框状态（两步：输入邮箱 → 设置新密码）
  const [showForgot, setShowForgot] = useState(false);
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotLoading, setForgotLoading] = useState(false);
  const [forgotError, setForgotError] = useState('');
  const [forgotStep, setForgotStep] = useState<'email' | 'token'>('email');
  const [resetToken, setResetToken] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  // 2FA/TOTP 二次验证状态：密码/验证码通过后需要 TOTP 码
  const [totpPending, setTotpPending] = useState<string | null>(null); // tmp_token
  const [totpCode, setTotpCode] = useState('');

  // 机器人校验（ALTCHA）：提交时带上答案，失败后必须重新领题（服务端用后即焚）
  const altcha = useAltcha();

  /** 校验状态是否可提交：关闭时直接放行，未答完/失败则先提示。 */
  const captchaReady = (): boolean => {
    if (altcha.state === 'disabled' || altcha.state === 'verified') return true;
    setError(t('正在完成机器人校验，请稍候…'));
    if (altcha.state === 'error') altcha.reset();
    return false;
  };

  // 发送验证码（邮箱验证码登录）
  const handleSendCode = async (): Promise<void> => {
    setError('');
    if (!email) {
      setError(t('请输入邮箱'));
      return;
    }
    setCodeSending(true);
    try {
      const res = await api.loginSendCode(email);
      const data = res?.data || {};
      if (data.code) {
        // 未配置 SMTP（开发环境）：直接填入返回的验证码
        setCode(data.code);
        setSuccess(t('未配置邮件服务，验证码已自动填入'));
      } else {
        setSuccess(t('验证码已发送至邮箱，5 分钟内有效'));
      }
      // 60 秒重发倒计时
      setCodeCountdown(60);
      codeTimerRef.current = setInterval(() => {
        setCodeCountdown((c) => {
          if (c <= 1 && codeTimerRef.current) {
            clearInterval(codeTimerRef.current);
            codeTimerRef.current = null;
            return 0;
          }
          return c - 1;
        });
      }, 1000);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('验证码发送失败'));
    } finally {
      setCodeSending(false);
    }
  };

  React.useEffect(() => {
    return () => {
      if (codeTimerRef.current) clearInterval(codeTimerRef.current);
    };
  }, []);

  // 登录成功后写入会话并跳转（密码/TOTP 两条路径共用）
  const completeLogin = (data: { token: string; email: string; username?: string; role?: string; expires_at?: number; must_change_password?: boolean }): void => {
    // 后端契约是秒级时间戳；防御性兼容：若上游返回毫秒级则不重复乘 1000
    const rawExp = Number(data.expires_at);
    const expiresMs = Number.isFinite(rawExp) && rawExp > 0
      ? (rawExp < 1e12 ? rawExp * 1000 : rawExp)
      : Date.now() + 24 * 60 * 60 * 1000;
    setString(AUTH.TOKEN, data.token);
    setString(AUTH.EMAIL, data.email);
    // 用户名为空时回退 email（侧边栏需要非空展示），不再写入「@」前缀
    setString(AUTH.USERNAME, data.username || '');
    setString(AUTH.ROLE, data.role || 'user');
    setString(AUTH.EXPIRES_AT, String(expiresMs));
    // 首次启动的内置管理员用公开弱口令（123456）初始化：强制去改密页，
    // 不阻断登录（否则拿不到初始密码就无法进入）。
    if (data.must_change_password) {
      setString(AUTH.MUST_CHANGE_PASSWORD, '1');
      navigate('/profile?force_password=1');
      return;
    }
    remove(AUTH.MUST_CHANGE_PASSWORD);
    navigate('/');
  };

  // 提交 TOTP 二次验证（require_2fa 流程的第二步）
  const handleTotpSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setError('');
    if (!totpCode.trim()) {
      setError(t('请输入两步验证码'));
      return;
    }
    setLoading(true);
    try {
      const res = await api.loginTotp(totpPending as string, totpCode.trim());
      if (res.success && res.data) {
        completeLogin(res.data);
      } else {
        setError(t('登录失败：响应格式错误'));
      }
    } catch (err) {
      setError(friendlyLoginError(err, t));
    } finally {
      setLoading(false);
    }
  };

  // 提交验证码登录
  const handleCodeSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setError('');
    if (!email || !code.trim()) {
      setError(t('请输入邮箱和验证码'));
      return;
    }
    if (!captchaReady()) return;
    setLoading(true);
    try {
      const res = await api.loginWithCode(email, code.trim(), altcha.payload ?? undefined);
      if (res.success && res.data?.require_2fa) {
        setTotpPending(res.data.tmp_token ?? null);
        setTotpCode('');
      } else if (res.success && res.data) {
        completeLogin(res.data);
      } else {
        setError(t('登录失败：响应格式错误'));
      }
    } catch (err) {
      setError(friendlyLoginError(err, t));
    } finally {
      setLoading(false);
      // 服务端校验题用后即焚：每次提交后都重新领题，否则下一次必报「已过期」
      altcha.reset();
    }
  };

  // 打开忘记密码弹窗，预填当前邮箱
  const openForgot = (): void => {
    setForgotEmail(email || '');
    setForgotError('');
    setForgotStep('email');
    setResetToken('');
    setNewPassword('');
    setConfirmPassword('');
    setShowForgot(true);
  };

  // 提交忘记密码请求
  const handleForgotSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setForgotError('');
    if (!forgotEmail) {
      setForgotError(t('请输入邮箱'));
      return;
    }
    setForgotLoading(true);
    try {
      const res = await api.forgotPassword(forgotEmail);
      const data = res?.data || {};
      if (data.sent) {
        // 邮件已发出：进入第 2 步，输入邮件中的 token 设置新密码
        setForgotStep('token');
      } else if (data.token) {
        // 未配置邮件：直接进入第 2 步，自动填入返回的 token
        setResetToken(data.token);
        setForgotStep('token');
      } else {
        setForgotStep('token');
      }
    } catch (err) {
      setForgotError(err instanceof Error ? err.message : t('发送重置链接失败'));
    } finally {
      setForgotLoading(false);
    }
  };

  // 提交重置密码
  const handleResetSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setForgotError('');
    if (!resetToken.trim()) {
      setForgotError(t('请输入重置 Token'));
      return;
    }
    if (newPassword.length < 6) {
      setForgotError(t('新密码至少 6 位'));
      return;
    }
    if (newPassword !== confirmPassword) {
      setForgotError(t('两次输入的密码不一致'));
      return;
    }
    setForgotLoading(true);
    try {
      await api.resetPassword(resetToken.trim(), newPassword);
      setShowForgot(false);
      setSuccess(t('密码已重置，请使用新密码登录'));
      setEmail(forgotEmail || email);
      setPassword('');
    } catch (err) {
      setForgotError(err instanceof Error ? err.message : t('重置失败'));
    } finally {
      setForgotLoading(false);
    }
  };

  // OAuth 登录：Google / GitHub / LinuxDO（未配置时后端会返回明确错误）
  const handleOAuthLogin = (provider: 'google' | 'github' | 'linuxdo'): void => {
    window.location.href = `/api/auth/${provider}`;
  };

  useEffect(() => {
    const state = location.state as { registered?: boolean; email?: string } | null;
    if (state?.registered && !registeredHandled.current) {
      registeredHandled.current = true;
      setSuccess(t('注册成功，请登录'));
      setEmail(state.email || '');
      // 清除 state 防止重复提示
      window.history.replaceState({}, document.title);
    }
  }, [location, t]);

  // OAuth 登录回跳：callback 已 302 回本页并把一次性 ticket 放进 URL fragment
  // （#oauth_ticket=xxx），或错误码（#oauth_error=xxx）。token 不进 URL。
  useEffect(() => {
    const hash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
    if (!hash) return;
    const params = new URLSearchParams(hash);
    const ticket = params.get('oauth_ticket');
    const oauthErr = params.get('oauth_error');
    // 消费后清掉 fragment，避免刷新重复请求 / 停留在敏感参数上
    const cleanUrl = window.location.pathname + window.location.search;
    const OAUTH_ERRORS: Record<string, string> = {
      no_code: 'OAuth 授权未完成（缺少 code），请重试',
      missing_state: 'OAuth 授权已失效（缺少 state），请重试',
      invalid_state: 'OAuth 授权已过期或被截获，请重新发起登录',
      upstream_failed: '第三方授权服务暂不可用，请稍后重试',
      disabled: '该账号已被禁用，请联系管理员',
      need_bind: '该邮箱已有密码账号。请先用密码登录，再到「个人中心」绑定此第三方账号',
      create_failed: '创建账号失败，请稍后重试',
    };
    if (oauthErr) {
      window.history.replaceState({}, document.title, cleanUrl);
      setError(OAUTH_ERRORS[oauthErr] || t('第三方登录失败，请重试'));
      return;
    }
    if (!ticket) return;
    window.history.replaceState({}, document.title, cleanUrl);
    setLoading(true);
    void (async () => {
      try {
        const res = await api.oauthConsume(ticket);
        if (res.success && res.data) {
          completeLogin(res.data);
        } else {
          setError(t('第三方登录失败，请重试'));
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : t('第三方登录失败，请重试'));
      } finally {
        setLoading(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 邮件重置链接直达：?reset_token=xxx 自动打开第 2 步（填 token + 新密码）
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const token = params.get('reset_token');
    if (token) {
      setResetToken(token);
      setForgotStep('token');
      setShowForgot(true);
      // 清理 URL，避免刷新重复打开
      window.history.replaceState({}, document.title, window.location.pathname);
    }
  }, []);

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setError('');
    if (!email || !password) {
      setError(t('请输入邮箱/用户名和密码'));
      return;
    }
    if (!captchaReady()) return;
    setLoading(true);
    try {
      const res = await api.login(email, password, altcha.payload ?? undefined);
      if (res.success && res.data?.require_2fa) {
        // 2FA/TOTP：密码已通过，进入二次验证步骤
        setTotpPending(res.data.tmp_token ?? null);
        setTotpCode('');
      } else if (res.success && res.data) {
        completeLogin(res.data);
      } else {
        setError(t('登录失败：响应格式错误'));
      }
    } catch (err) {
      setError(friendlyLoginError(err, t));
    } finally {
      setLoading(false);
      // 服务端校验题用后即焚：每次提交后都重新领题，否则下一次必报「已过期」
      altcha.reset();
    }
  };

  const toggleTheme = (): void => {
    void cycleTheme();
  };

  // 语言切换：循环 6 种语言，持久化后无需登录即可生效
  const toggleLanguage = (): void => {
    const cur = i18n.language || 'zh';
    const idx = SUPPORTED_LANGS.findIndex((l) => l.code === cur);
    const next = SUPPORTED_LANGS[(idx + 1) % SUPPORTED_LANGS.length].code;
    setLanguage(next);
  };

  return (
    <div style={{
      minHeight: '100vh',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      background: 'var(--bg-color)',
      padding: '16px',
      position: 'relative',
      overflow: 'hidden',
    }}>

      {/* 右上角工具组：语言切换 + 主题切换 */}
      <div style={{
        position: 'fixed',
        top: '20px',
        right: '20px',
        display: 'flex',
        gap: '8px',
        zIndex: 1000,
      }}>
        <button
          onClick={toggleLanguage}
          style={{
            width: '44px',
            height: '44px',
            borderRadius: '12px',
            background: 'var(--card-bg)',
            border: '1px solid var(--border-color)',
            color: 'var(--text-main)',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            boxShadow: 'var(--card-shadow)',
            transition: 'border-color 0.2s ease',
            fontSize: '13px',
            fontWeight: 600,
          }}
          title={t('切换语言')}
        >
          {(() => {
            const idx = SUPPORTED_LANGS.findIndex((l) => l.code === (i18n.language || 'zh'));
            return SUPPORTED_LANGS[(idx + 1) % SUPPORTED_LANGS.length].label;
          })()}
        </button>
        <button
          onClick={toggleTheme}
          style={{
            width: '44px',
            height: '44px',
            borderRadius: '12px',
            background: 'var(--card-bg)',
            border: '1px solid var(--border-color)',
            color: 'var(--text-main)',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            boxShadow: 'var(--card-shadow)',
            transition: 'border-color 0.2s ease',
          }}
          title={t('切换主题')}
          aria-label={t('切换主题')}
        >
          <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" style={{ width: '20px', height: '20px' }}>
            <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
          </svg>
        </button>
      </div>

      <div style={{
        background: 'var(--card-bg)',
        border: '1px solid var(--border-color)',
        borderRadius: '14px',
        padding: '32px',
        width: '100%',
        maxWidth: '380px',
        boxShadow: 'var(--card-shadow)',
        animation: 'fadeIn 0.2s ease',
      }}>
        <div style={{ textAlign: 'center', marginBottom: '22px' }}>
          <div style={{
            width: '44px',
            height: '44px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            margin: '0 auto 14px',
          }}>
            <img src={branding.logo_url} alt={branding.panel_name} width={44} height={44} />
          </div>
          <h1 style={{ fontSize: '20px', fontWeight: 600, color: 'var(--text-main)', marginBottom: '4px', fontFamily: "'Inter', sans-serif", letterSpacing: '-0.4px' }}>
            {branding.panel_name} Gateway
          </h1>
          <p style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
            {t('登录管理面板')}
          </p>
        </div>

        {error && (
          <div className="error-message">{error}</div>
        )}

        {success && !totpPending && (
          <div className="success-message">{success}</div>
        )}

        {/* 2FA/TOTP 二次验证：密码/验证码通过后进入此步骤 */}
        {totpPending ? (
          <form onSubmit={handleTotpSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <p style={{ fontSize: '13px', color: 'var(--text-muted)', margin: '0 0 10px' }}>
              {t('账号已开启两步验证，请输入认证器中的 6 位验证码')}
            </p>
            <div className="form-group">
              <label htmlFor="totp-code">{t('两步验证码')}</label>
              <input
                id="totp-code"
                type="text"
                className="form-input"
                placeholder={t('6 位验证码')}
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value)}
                autoFocus
                disabled={loading}
                maxLength={6}
                inputMode="numeric"
                autoComplete="one-time-code"
              />
            </div>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={loading}
              style={{ width: '100%', justifyContent: 'center', padding: '9px', marginTop: '8px', fontSize: '13px' }}
            >
              {loading ? t('验证中...') : t('验证并登录')}
            </button>
            <button
              type="button"
              onClick={() => { setTotpPending(null); setTotpCode(''); setError(''); }}
              style={{
                background: 'none', border: 'none', cursor: 'pointer',
                fontSize: '12px', color: 'var(--text-muted)', padding: '8px 0 0',
              }}
            >
              {t('返回重新登录')}
            </button>
          </form>
        ) : (
        <>
        {/* 机器人校验：ALTCHA 挂载即自动求解；Turnstile 渲染 Cloudflare 组件。
            提供方由后端 challenge 的 provider 字段决定，前端不自选。 */}
        {altcha.provider === 'turnstile' ? (
          <div>
            <TurnstileWidget
              key={altcha.widgetKey}
              siteKey={altcha.siteKey}
              onToken={altcha.setTurnstileToken}
              onError={altcha.markError}
            />
            {altcha.state === 'error' && (
              <button
                type="button"
                onClick={altcha.reset}
                style={{
                  background: 'none', border: 'none', cursor: 'pointer',
                  fontSize: '12px', color: 'var(--error-color, #dc2626)', padding: '0 0 12px',
                }}
              >
                {t('机器人校验失败，点击重试')}
              </button>
            )}
          </div>
        ) : (
          <AltchaWidget state={altcha.state} onRetry={altcha.reset} />
        )}

        {/* 登录方式切换：密码 / 邮箱验证码 */}
        <div style={{
          display: 'flex',
          background: 'var(--btn-secondary-bg)',
          borderRadius: '8px',
          padding: '3px',
          marginBottom: '14px',
        }}>
          {[
            { key: 'password' as const, label: t('密码登录') },
            { key: 'code' as const, label: t('验证码登录') },
          ].map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => { setLoginMode(tab.key); setError(''); setSuccess(''); }}
              style={{
                flex: 1,
                padding: '6px 0',
                borderRadius: '6px',
                fontSize: '12.5px',
                fontWeight: 500,
                cursor: 'pointer',
                border: 'none',
                background: loginMode === tab.key ? 'var(--card-bg)' : 'transparent',
                color: loginMode === tab.key ? 'var(--text-main)' : 'var(--text-muted)',
                boxShadow: loginMode === tab.key ? '0 1px 3px rgba(0,0,0,0.2)' : 'none',
                transition: 'background 0.15s ease, color 0.15s ease',
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {loginMode === 'password' ? (
          <>
            <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <div className="form-group">
                <label htmlFor="email">{t('邮箱 / 用户名')}</label>
                <input
                  id="email"
                  type="text"
                  className="form-input"
                  placeholder={t('邮箱或用户名均可登录')}
                  autoComplete="username"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoFocus
                  disabled={loading}
                />
              </div>
              <div className="form-group">
                <label htmlFor="password">{t('密码')}</label>
                <div className="password-input-wrap">
                  <input
                    id="password"
                    type={showPassword ? 'text' : 'password'}
                    className="form-input password-input"
                    placeholder={t('请输入密码')}
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    disabled={loading}
                  />
                  <button
                    type="button"
                    className="password-input-toggle"
                    tabIndex={-1}
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? t('隐藏密码') : t('显示密码')}
                    title={showPassword ? t('隐藏密码') : t('显示密码')}
                  >
                    {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
              </div>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={loading}
                style={{ width: '100%', justifyContent: 'center', padding: '9px', marginTop: '8px', fontSize: '13px' }}
              >
                {loading ? t('登录中...') : t('登录')}
              </button>
            </form>

            <div style={{ textAlign: 'right', marginTop: '8px' }}>
              <button
                type="button"
                onClick={openForgot}
                style={{
                  fontSize: '12px',
                  color: 'var(--accent-color)',
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  padding: 0,
                }}
              >
                {t('忘记密码？')}
              </button>
            </div>
          </>
        ) : (
          <form onSubmit={handleCodeSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <div className="form-group">
              <label htmlFor="code-email">{t('邮箱')}</label>
              <input
                id="code-email"
                type="text"
                className="form-input"
                placeholder={t('请输入邮箱')}
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoFocus
                disabled={loading}
              />
            </div>
            <div className="form-group">
              <label htmlFor="login-code">{t('两步验证码')}</label>
              <div style={{ display: 'flex', gap: '8px' }}>
                <input
                  id="login-code"
                  type="text"
                  className="form-input"
                  placeholder={t('6 位验证码')}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  disabled={loading}
                  maxLength={6}
                  style={{ flex: 1, margin: 0 }}
                />
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={handleSendCode}
                  disabled={codeSending || codeCountdown > 0}
                  style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                >
                  {codeSending ? t('发送中...') : codeCountdown > 0 ? `${codeCountdown}s` : t('发送验证码')}
                </button>
              </div>
            </div>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={loading}
              style={{ width: '100%', justifyContent: 'center', padding: '9px', marginTop: '8px', fontSize: '13px' }}
            >
              {loading ? t('验证中...') : t('验证码登录')}
            </button>
          </form>
        )}
        </>
        )}

        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', margin: '16px 0' }}>
          <div style={{ flex: 1, height: '1px', background: 'var(--border-color)' }} />
          <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{t('或')}</span>
          <div style={{ flex: 1, height: '1px', background: 'var(--border-color)' }} />
        </div>

        <button
          type="button"
          onClick={() => handleOAuthLogin('google')}
          className="btn btn-outline"
          style={{ width: '100%', justifyContent: 'center', padding: '9px', fontSize: '13px', gap: '8px' }}
        >
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" style={{ width: '16px', height: '16px' }}>
            <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" />
            <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
            <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z" />
            <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
          </svg>
          {t('使用 Google 登录')}
        </button>

        <button
          type="button"
          onClick={() => handleOAuthLogin('github')}
          className="btn btn-outline"
          style={{ width: '100%', justifyContent: 'center', padding: '9px', fontSize: '13px', gap: '8px', marginTop: '8px' }}
        >
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" style={{ width: '15px', height: '15px' }}>
            <path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
          </svg>
          {t('使用 GitHub 登录')}
        </button>

        <button
          type="button"
          onClick={() => handleOAuthLogin('linuxdo')}
          className="btn btn-outline"
          style={{ width: '100%', justifyContent: 'center', padding: '9px', fontSize: '13px', gap: '8px', marginTop: '8px' }}
        >
          {/* LinuxDO 品牌图标（参照 new-api icon-linuxdo） */}
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" role="img" style={{ width: '15px', height: '15px', flexShrink: 0 }}>
            <title>LinuxDO</title>
            <path
              d="M7.44 0h.13c.09 0 .19 0 .28 0h.43c.09 0 .18 0 .27 0h.25c.09 0 .17.03.26.08.15.03.29.06.44.08 1.97.38 3.78 1.47 4.95 3.11.04.06.09.12.13.18.67.96 1.15 2.11 1.3 3.28v.26c0 .15 0 .29 0 .44v.13c0 .09 0 .19 0 .28v.43c0 .09 0 .18 0 .27v.25c0 .09-.03.17-.08.26-.03.15-.06.29-.08.44-.38 1.97-1.47 3.78-3.11 4.95-.06.04-.12.09-.18.13-.96.67-2.11 1.15-3.28 1.3h-.26c-.15 0-.29 0-.44 0h-.13c-.09 0-.19 0-.28 0h-.43c-.09 0-.18 0-.27 0h-.25c-.09 0-.17-.03-.26-.08-.15-.03-.29-.06-.44-.08-1.97-.38-3.78-1.47-4.95-3.11L.59 12.6c-.67-.96-1.15-2.11-1.3-3.28v-.26c0-.15 0-.29 0-.44v-.13c0-.09 0-.19 0-.28v-.43c0-.09 0-.18 0-.27v-.25c0-.09.03-.17.08-.26.03-.15.06-.29.08-.44.38-1.97 1.47-3.78 3.11-4.95.06-.04.12-.09.18-.13C4.42.73 5.57.26 6.74.1c.26-.03.41-.1.7-.1Z"
              fill="#efefef"
            />
            <path
              d="M1.27 11.33h13.45c-.94 1.89-2.51 3.21-4.51 3.88-1.99.59-3.96.37-5.8-.57-1.25-.7-2.67-1.9-3.14-3.3Z"
              fill="#feb005"
            />
            <path
              d="M12.54 1.99c.87.7 1.82 1.59 2.18 2.68H1.27c.87-1.74 2.33-3.13 4.2-3.78 2.44-.79 5-.47 7.07 1.1Z"
              fill="#1d1d1f"
            />
          </svg>
          {t('LinuxDO 登录')}
        </button>

        <div style={{ textAlign: 'center', marginTop: '16px' }}>
          <a href="/register" style={{ fontSize: '13px', color: 'var(--accent-color)', textDecoration: 'none' }}>
            {t('还没有账号？立即注册')}
          </a>
        </div>

      </div>

      {showForgot && (
        <div className="modal-overlay">
          <div className="modal" style={{ maxWidth: 380, width: '90%' }}>
            <div className="modal-header">
              <h3>{t('忘记密码')}</h3>
              <button className="modal-close" onClick={() => setShowForgot(false)} aria-label={t('关闭')}>&times;</button>
            </div>
            <div className="modal-body">
              {forgotStep === 'email' ? (
                <>
                  <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 12 }}>
                    {t('输入注册邮箱。已配置邮件服务时会发送重置邮件；未配置邮件服务时，界面会进入下一步并给出重置凭据。')}
                  </p>
                  {forgotError && <div className="error-message">{forgotError}</div>}
                  <form onSubmit={handleForgotSubmit}>
                    <div className="form-group">
                      <label htmlFor="forgot-email">{t('邮箱')}</label>
                      <input
                        id="forgot-email"
                        type="email"
                        className="form-input"
                        placeholder={t('请输入邮箱')}
                        value={forgotEmail}
                        onChange={(e) => setForgotEmail(e.target.value)}
                        autoFocus
                        disabled={forgotLoading}
                      />
                    </div>
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={forgotLoading}
                      style={{ width: '100%', justifyContent: 'center', padding: '9px', fontSize: '13px' }}
                    >
                      {forgotLoading ? t('发送中...') : t('下一步')}
                    </button>
                  </form>
                </>
              ) : (
                <>
                  <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 12 }}>
                    {t('输入邮件中的重置 Token 并设置新密码（1 小时内有效）。')}
                  </p>

                  {forgotError && <div className="error-message">{forgotError}</div>}
                  <form onSubmit={handleResetSubmit}>
                    <div className="form-group">
                      <label htmlFor="reset-token">{t('重置 Token')}</label>
                      <input
                        id="reset-token"
                        type="text"
                        className="form-input"
                        placeholder={t('邮件中的重置 Token')}
                        value={resetToken}
                        onChange={(e) => setResetToken(e.target.value)}
                        autoFocus
                        disabled={forgotLoading}
                      />
                    </div>
                    <div className="form-group">
                      <label htmlFor="new-password">{t('新密码')}</label>
                      <div className="password-input-wrap">
                        <input
                          id="new-password"
                          type={showNewPassword ? 'text' : 'password'}
                          className="form-input password-input"
                          placeholder={t('至少 6 位')}
                          autoComplete="new-password"
                          value={newPassword}
                          onChange={(e) => setNewPassword(e.target.value)}
                          disabled={forgotLoading}
                        />
                        <button
                          type="button"
                          className="password-input-toggle"
                          tabIndex={-1}
                          onClick={() => setShowNewPassword((v) => !v)}
                          aria-label={showNewPassword ? t('隐藏密码') : t('显示密码')}
                          title={showNewPassword ? t('隐藏密码') : t('显示密码')}
                        >
                          {showNewPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                        </button>
                      </div>
                    </div>
                    <div className="form-group">
                      <label htmlFor="confirm-password">{t('确认新密码')}</label>
                      <input
                        id="confirm-password"
                        type={showNewPassword ? 'text' : 'password'}
                        className="form-input"
                        placeholder={t('再次输入新密码')}
                        autoComplete="new-password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        disabled={forgotLoading}
                      />
                    </div>
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={forgotLoading}
                      style={{ width: '100%', justifyContent: 'center', padding: '9px', fontSize: '13px' }}
                    >
                      {forgotLoading ? t('重置中...') : t('重置密码')}
                    </button>
                  </form>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
