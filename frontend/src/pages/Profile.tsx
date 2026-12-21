import { accountErrorKey } from '../lib/accountErrors';
import QuotaAmount from '../components/QuotaAmount';
import { useCallback, useState, useEffect } from 'react';
import { useQuotaRate } from '../lib/quotaRate';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, Copy, ScrollText, UserRound, Wallet } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useToast } from '../components/Toast';
import { Card, Input } from '../components/ui';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import PageHeader from '../components/PageHeader';
import ProfilePlanStatus from '../components/ProfilePlanStatus';
import AccountCheckinCard from '../components/AccountCheckinCard';
import { formatCurrency, formatDateTime } from '../lib/format';
import { getString, remove } from '../lib/storage';
import { STORAGE_KEYS } from '../lib/storage-keys';
import { lazy, Suspense } from 'react';
import {
  fetchOauthAvailabilitySafe,
  isOauthProviderEnabled,
  oauthBindErrorI18nKey,
} from '../api/endpoints/oauth';
import type { OauthAvailabilityMap } from '../types/oauth';
import './Profile.css';

const { AUTH } = STORAGE_KEYS;
// Editing the confirmation code should not regenerate the QR matrix.
// 二维码只在两步验证设置流程里渲染；按需加载，不进入个人资料首屏。
const SetupQRCode = lazy(() => import('react-qr-code'));

interface Me {
  id?: string;
  email?: string;
  username?: string;
  role?: string;
  quota?: number | null;
  used_quota?: number;
  remaining?: number;
  created_at?: number;
  totp_enabled?: boolean;
  // OAuth 绑定状态（后端 mask_user 只暴露布尔位，不回传身份 id）
  oauth_github?: boolean;
  oauth_google?: boolean;
  oauth_linuxdo?: boolean;
  // 是否已设置真实密码（决定第三方解绑的防锁死提示文案）
  password_set?: boolean;
}

export default function Profile(): JSX.Element {
  const { rate } = useQuotaRate();
  const { t, i18n } = useTranslation();
  const addToast = useToast();
  const [params] = useSearchParams();
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  /** FE-19：账户信息读取失败不能静默降级（否则 OAuth 区块把已绑定误显示为未绑定） */
  const [loadError, setLoadError] = useState('');

  const [oldPw, setOldPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [pwSaving, setPwSaving] = useState(false);
  const [pwError, setPwError] = useState('');

  // 用户名自助修改（对齐 new-api UpdateSelf）
  const [usernameEdit, setUsernameEdit] = useState('');
  const [usernameSaving, setUsernameSaving] = useState(false);
  const [usernameError, setUsernameError] = useState('');

  // 2FA/TOTP 状态（P1）
  const [totpEnabled, setTotpEnabled] = useState(false);
  const [totpSetup, setTotpSetup] = useState<{ secret: string; otpauth_uri: string } | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [totpPw, setTotpPw] = useState('');
  const [totpBusy, setTotpBusy] = useState(false);
  const [totpError, setTotpError] = useState('');

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── 第三方账号（OAuth）绑定 ──────────────────────────────
  const [oauthBusy, setOauthBusy] = useState<string | null>(null);

  // 第三方登录可用性（公开端点，匿名可读）：null = 未知 → 回退全部可绑定。
  // 后端明确说未配置的 provider，不展示可点的绑定入口（避免点了必然失败）。
  const [oauthAvailability, setOauthAvailability] = useState<OauthAvailabilityMap | null>(null);
  useEffect(() => {
    let alive = true;
    void fetchOauthAvailabilitySafe().then((map) => {
      if (alive) setOauthAvailability(map);
    });
    return () => {
      alive = false;
    };
  }, []);

  // 绑定回跳结果：oauth_handle_callback 绑完 302 回本页 #oauth_bind=xx&status=ok|error&reason=
  useEffect(() => {
    const hash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
    if (!hash.includes('oauth_bind=')) return;
    const params = new URLSearchParams(hash);
    const provider = params.get('oauth_bind') || '';
    const status = params.get('status') || '';
    const reason = params.get('reason') || '';
    // 清理 fragment，避免刷新重复提示
    window.history.replaceState({}, document.title, window.location.pathname + window.location.search);
    const label = provider === 'github' ? 'GitHub' : provider === 'google' ? 'Google' : provider === 'linuxdo' ? 'LinuxDO' : provider;
    if (status === 'ok') {
      addToast(`${label} ${t('绑定成功')}`);
      void load();
    } else {
      // reason → 三语文案集中在 oauth.ts 的纯函数里；未知 reason 走兜底
      addToast(t(oauthBindErrorI18nKey(reason)), 'error');
      void load();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 发起绑定：POST 拿授权 URL（带 Bearer 校验当前用户），再整页跳到上游授权 */
  const handleOAuthBind = async (provider: 'github' | 'google' | 'linuxdo'): Promise<void> => {
    setOauthBusy(provider);
    try {
      const res = await api.oauthBindStart(provider);
      const url = res?.data?.url;
      if (url) {
        window.location.href = url;
        return; // 整页跳走，不再复位 busy
      }
      addToast(t('该第三方登录未配置，无法绑定'), 'error');
    } catch (err) {
      addToast(err instanceof Error ? err.message : t('发起绑定失败'), 'error');
    } finally {
      setOauthBusy(null);
    }
  };

  const handleOAuthUnbind = async (provider: 'github' | 'google' | 'linuxdo'): Promise<void> => {
    setOauthBusy(provider);
    try {
      await api.oauthUnbind(provider);
      addToast(t('已解绑'));
      await load();
    } catch (err) {
      addToast(err instanceof Error ? err.message : t('解绑失败'), 'error');
    } finally {
      setOauthBusy(null);
    }
  };

  /** 解绑入口：解绑会移除一种登录方式（后端有防锁死校验），先二次确认 */
  const requestOAuthUnbind = (provider: 'github' | 'google' | 'linuxdo', label: string): void => {
    setConfirmState({
      title: t('解绑第三方账号？'),
      message: t('解绑后你将无法使用 {{provider}} 登录本账号。确定继续吗？', { provider: label }),
      confirmText: t('解绑'),
      danger: true,
      onConfirm: () => handleOAuthUnbind(provider),
    });
  };

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const res = await api.getMe();
      const data = (res?.data ?? null) as Me | null;
      setMe(data);
      setUsernameEdit(data?.username ?? '');
      setTotpEnabled(Boolean(data?.totp_enabled));
    } catch (err) {
      setMe(null);
      setLoadError(t(accountErrorKey(err, '无法加载账户信息')));
    } finally {
      setLoading(false);
    }
  }, [t]);

  const handleCopySecret = async (): Promise<void> => {
    if (!totpSetup?.secret) return;
    try {
      await navigator.clipboard.writeText(totpSetup.secret);
      addToast(t('已复制到剪贴板'));
    } catch {
      addToast(t('复制失败，请手动选择复制'), 'error');
    }
  };

  /** 自助修改用户名（PUT /api/users/self） */
  const handleUpdateUsername = async (): Promise<void> => {
    setUsernameError('');
    const name = usernameEdit.trim();
    if (!name) { setUsernameError(t('用户名不能为空')); return; }
    if (name === (me?.username ?? '')) { setUsernameError(t('用户名未变化')); return; }
    setUsernameSaving(true);
    try {
      await api.updateSelf({ username: name });
      addToast(t('用户名已更新'));
      const res = await api.getMe();
      const data = (res?.data ?? null) as Me | null;
      setMe(data);
    } catch (err) {
      setUsernameError(err instanceof Error ? err.message : String(err));
    } finally {
      setUsernameSaving(false);
    }
  };

  const handleChangePassword = async (): Promise<void> => {
    setPwError('');
    if (!oldPw) { setPwError(t('请输入当前密码')); return; }
    if (newPw.length < 6) { setPwError(t('新密码至少 6 位')); return; }
    if (newPw !== confirmPw) { setPwError(t('两次输入的新密码不一致')); return; }
    setPwSaving(true);
    try {
      await api.changePassword(oldPw, newPw);
      addToast(t('密码已修改，下次登录请使用新密码'));
      setOldPw(''); setNewPw(''); setConfirmPw('');
      // 强制改密流程完成：清除标记（后端改密后也会撤销所有会话，
      // 用户需用新密码重新登录）
      if (getString(AUTH.MUST_CHANGE_PASSWORD)) {
        remove(AUTH.MUST_CHANGE_PASSWORD);
      }
    } catch (err) {
      setPwError(t(accountErrorKey(err, '修改密码失败，请重试')));
    } finally {
      setPwSaving(false);
    }
  };

  // ── 2FA/TOTP ──────────────────────────────────────────────

  // 生成新 secret（不落库）：显示 secret + otpauth URI 供认证器录入
  const handleTotpSetup = async (): Promise<void> => {
    setTotpError('');
    setTotpBusy(true);
    try {
      const res = await api.totpSetup();
      const data = (res?.data ?? {}) as { secret?: string; otpauth_uri?: string; otpauth_url?: string };
      if (data.secret) {
        setTotpSetup({ secret: data.secret, otpauth_uri: data.otpauth_uri || data.otpauth_url || '' });
        setTotpCode('');
      } else {
        setTotpError(t('生成密钥失败'));
      }
    } catch (err) {
      setTotpError(err instanceof Error ? err.message : String(err));
    } finally {
      setTotpBusy(false);
    }
  };

  // 提交一次验证码启用（secret 落库）
  const handleTotpEnable = async (): Promise<void> => {
    setTotpError('');
    if (!totpCode.trim()) { setTotpError(t('请输入验证码')); return; }
    setTotpBusy(true);
    try {
      await api.totpEnable(totpCode.trim());
      setTotpEnabled(true);
      setTotpSetup(null);
      setTotpCode('');
      addToast(t('两步验证已启用'));
    } catch (err) {
      setTotpError(err instanceof Error ? err.message : String(err));
    } finally {
      setTotpBusy(false);
    }
  };

  // 停用（需当前密码）
  const handleTotpDisable = async (): Promise<void> => {
    setTotpError('');
    if (!totpPw) { setTotpError(t('请输入当前密码')); return; }
    setTotpBusy(true);
    try {
      await api.totpDisable(totpPw);
      setTotpEnabled(false);
      setTotpPw('');
      addToast(t('两步验证已停用'));
    } catch (err) {
      setTotpError(err instanceof Error ? err.message : String(err));
    } finally {
      setTotpBusy(false);
    }
  };

  const firstLogin = Boolean(getString(AUTH.MUST_CHANGE_PASSWORD));
  const approx = me && Number.isSafeInteger(me.remaining) && rate
    ? formatCurrency(Number(me.remaining) / rate, i18n.language, 'CNY') : '';
  const isAdmin = me?.role === 'admin';

  return (
    <div className="profile-home">
      <PageHeader title={t('个人中心')} subtitle={t('查看账户信息与安全设置')} />
      {firstLogin && <p className="profile-notice" role="status">
        {t('请先修改初始密码。')}{' '}<a href="#profile-password">{t('修改密码')}</a>
      </p>}
      <nav className="profile-quicknav" aria-label={t('个人中心导航')}>
        <a href="#profile-account">{t('账户信息')}</a>
        <a href="#profile-wallet">{t('余额与签到')}</a>
        <a href="#daily-checkin">{t('每日签到')}</a>
        <a href="#profile-password">{t('修改密码')}</a>
        <a href="#profile-totp">{t('两步验证')}</a>
        <a href="#profile-oauth">{t('第三方账号')}</a>
      </nav>

      <section id="profile-account" aria-label={t('账户信息')} className="profile-section">
        <h2 className="profile-section-title">{t('账户信息')}</h2>
        <Card className="profile-account">
          {loading && !me ? (
            <p className="profile-message" role="status">{t('加载中…')}</p>
          ) : me ? (
            <div className="profile-identity">
              <span className="profile-avatar" aria-hidden="true"><UserRound size={23} /></span>
              <div className="profile-identity-text">
                <div className="profile-identity-name">
                  <h2>{me.username || me.email || t('账户信息')}</h2>
                  {isAdmin && <span className="profile-badge">{t('管理员')}</span>}
                </div>
                {me.email && <p>{me.email}</p>}
                {me.id && <ProfilePlanStatus key={me.id} owner={me.id} />}
                <span className="profile-caption">{t('注册时间')} · {formatDateTime(me.created_at, i18n.language)}</span>
              </div>
              <details className="profile-identity-edit">
                <summary>{t('修改用户名')}</summary>
                <form className="profile-name-form" onSubmit={(event) => {
                  event.preventDefault(); void handleUpdateUsername();
                }}>
                  <Input label={t('用户名')} value={usernameEdit} onChange={(e) => setUsernameEdit(e.target.value)} />
                  <button type="submit" className="btn btn-outline btn-sm"
                    disabled={usernameSaving || usernameEdit.trim() === (me.username ?? '')}>
                    {usernameSaving ? t('保存中...') : t('保存')}
                  </button>
                  {usernameError && <p className="error-message" role="alert">{usernameError}</p>}
                </form>
              </details>
            </div>
          ) : (
            <div className="profile-message" role="alert">
              <p>{loadError || t('无法加载账户信息')}</p>
              <button type="button" className="btn btn-outline btn-sm" onClick={() => void load()}>
                {t('重试')}
              </button>
            </div>
          )}
        </Card>
      </section>

      <section id="profile-wallet" aria-label={t('余额与签到')} className="profile-section profile-summary">
        <h2 className="profile-section-title profile-summary-title">{t('余额与签到')}</h2>
        <Card title={t('个人钱包')} className="profile-balance">
          <dl className="profile-wallet-metrics">
            <div className="profile-wallet-primary">
              <dt>{t('剩余配额')}</dt>
              <dd><QuotaAmount value={me?.remaining} showExact />{approx && <span className="profile-caption">{t('折合约 {{amount}}', { amount: approx })}</span>}</dd>
            </div>
            <div><dt>{t('已用')}</dt><dd><QuotaAmount value={me?.used_quota} /></dd></div>
            <div><dt>{t('总配额')}</dt><dd>{me && me.quota === null ? '∞' : <QuotaAmount value={me?.quota} />}</dd></div>
          </dl>
          <nav className="profile-shortcuts" aria-label={t('个人钱包')}>
            <Link className="btn btn-outline btn-sm" to="/wallet">
              <Wallet size={14} aria-hidden="true" />{t('打开个人钱包')}<ArrowUpRight size={13} aria-hidden="true" />
            </Link>
            <Link className="btn btn-outline btn-sm" to={isAdmin ? '/orders-admin' : '/my-orders'}>
              <ScrollText size={14} aria-hidden="true" />{t(isAdmin ? '订单管理' : '我的订单')}
            </Link>
          </nav>
        </Card>
        <AccountCheckinCard focus={params.get('section') === 'checkin'} onClaim={() => { void load(); }} />
      </section>

      <section className="profile-security" aria-labelledby="profile-security-title">
        <h2 id="profile-security-title">{t('账户安全')}</h2>
        <div className="profile-security-grid">
      <div id="profile-password">
      <Card title={t('修改密码')}>
        <form className="settings-form" onSubmit={(e) => { e.preventDefault(); void handleChangePassword(); }}>
          <div className="form-group">
            <label htmlFor="profile-current-password">{t('当前密码')}</label>
            <input id="profile-current-password" className="form-input" type="password" value={oldPw}
              onChange={(e) => setOldPw(e.target.value)} autoComplete="current-password" />
          </div>
          <div className="form-group">
            <label htmlFor="profile-new-password">{t('新密码')}</label>
            <input id="profile-new-password" className="form-input" type="password" value={newPw}
              onChange={(e) => setNewPw(e.target.value)} autoComplete="new-password" />
            <span className="form-hint">{t('至少 6 位，建议混合字母与数字')}</span>
          </div>
          <div className="form-group">
            <label htmlFor="profile-confirm-password">{t('确认新密码')}</label>
            <input id="profile-confirm-password" className="form-input" type="password" value={confirmPw}
              onChange={(e) => setConfirmPw(e.target.value)} autoComplete="new-password" />
          </div>
          {pwError && <div className="error-message" role="alert">{pwError}</div>}
          <div className="settings-actions">
            <button type="submit" className="btn btn-primary" disabled={pwSaving}>
              {pwSaving ? t('修改中...') : t('修改密码')}
            </button>
          </div>
        </form>
      </Card>
      </div>

      <div id="profile-totp" className="profile-totp">
      <Card title={t('两步验证（TOTP）')}>
        <div className="settings-form">
          <div className="form-group">
            <span className="profile-badge profile-security-status">
              {!me ? '—' : totpEnabled ? t('已启用') : t('未启用')}
            </span>
            <p className="form-hint">
              {totpEnabled
                ? t('登录时需输入认证器中的 6 位验证码')
                : t('启用后登录需密码 + 动态验证码双重确认')}
            </p>
          </div>

          {me && !totpEnabled && !totpSetup && (
            <div className="settings-actions">
              <button className="btn btn-primary" onClick={() => void handleTotpSetup()} disabled={totpBusy}>
                {totpBusy ? t('生成中...') : t('开始设置')}
              </button>
            </div>
          )}

          {totpSetup && (
            <>
              <div className="form-group">
                <label htmlFor="profile-totp-secret">{t('密钥（Base32）')}</label>
                <div className="profile-secret">
                  <Input id="profile-totp-secret" value={totpSetup.secret} disabled />
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={() => void handleCopySecret()}
                    title={t('复制')}
                    aria-label={t('复制')}
                  >
                    <Copy size={14} />
                  </button>
                </div>
                <span className="form-hint">{t('在认证器中选择「手动录入」，粘贴上方密钥')}</span>
              </div>
              {totpSetup.otpauth_uri && (
                <div className="form-group">
                  <label>{t('扫码录入')}</label>
                  <div className="profile-qr">
                    <Suspense fallback={<span className="form-hint">{t('生成二维码…')}</span>}>
                    <SetupQRCode
                      value={totpSetup.otpauth_uri}
                      size={176}
                      bgColor="#ffffff"
                      fgColor="#111827"
                      level="M"
                      aria-label={t('两步验证二维码')}
                    />
                    </Suspense>
                  </div>
                  <span className="form-hint">
                    {t('用认证器扫码录入（5 分钟内有效），或手动输入上方密钥')}
                  </span>
                </div>
              )}
              <div className="form-group">
                <label htmlFor="profile-totp-code">{t('验证码')}</label>
                <input id="profile-totp-code" className="form-input" type="text" value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)} maxLength={6}
                  inputMode="numeric" autoComplete="one-time-code" />
                <span className="form-hint">{t('输入认证器显示的 6 位验证码完成启用')}</span>
              </div>
              {totpError && <div className="error-message">{totpError}</div>}
              <div className="settings-actions">
                <button className="btn btn-primary" onClick={() => void handleTotpEnable()} disabled={totpBusy}>
                  {totpBusy ? t('验证中...') : t('确认启用')}
                </button>
                <button className="btn btn-outline" onClick={() => { setTotpSetup(null); setTotpError(''); }} disabled={totpBusy}>
                  {t('取消')}
                </button>
              </div>
            </>
          )}

          {totpEnabled && (
            <>
              <div className="form-group">
                <label htmlFor="profile-totp-password">{t('当前密码')}</label>
                <input id="profile-totp-password" className="form-input" type="password" value={totpPw}
                  onChange={(e) => setTotpPw(e.target.value)} autoComplete="current-password" />
                <span className="form-hint">{t('停用两步验证需确认密码')}</span>
              </div>
              {totpError && <div className="error-message">{totpError}</div>}
              <div className="settings-actions">
                <button className="btn btn-danger" onClick={() => setConfirmState({
                  title: t('停用两步验证？'),
                  message: t('停用后登录将不再要求二次验证码，账号安全性会降低。确定继续吗？'),
                  confirmText: t('停用'),
                  danger: true,
                  onConfirm: () => handleTotpDisable(),
                })} disabled={totpBusy}>
                  {totpBusy ? t('停用中...') : t('停用两步验证')}
                </button>
              </div>
            </>
          )}
        </div>
      </Card>
      </div>

      <div id="profile-oauth" className="profile-oauth">
      <Card title={t('第三方账号')} className="profile-connected">
        <div className="settings-form">
          <p className="form-hint" style={{ margin: '0 0 4px' }}>
            {t('绑定后可用对应账号快捷登录。登录时优先按已绑定的第三方身份归属，避免邮箱相同导致串号。')}
          </p>
          {([
            { key: 'github', label: 'GitHub' },
            { key: 'google', label: 'Google' },
            { key: 'linuxdo', label: 'LinuxDO' },
          ] as const).map((p) => {
            const bound = me?.[`oauth_${p.key}` as keyof Me] === true;
            // FE-19：账户信息未加载成功时绑定状态未知，显示「—」并禁用操作 ——
            // 不能把未知状态渲染成「未绑定」（用户会重复发起绑定）。
            const unknown = me === null;
            // 可用性未知（null）时 isOauthProviderEnabled 返回 true（回退可绑定）；
            // 仅后端明确未配置时才禁用绑定入口。已绑定的解绑入口不受影响。
            const configured = isOauthProviderEnabled(oauthAvailability, p.key);
            const statusText = unknown
              ? '—'
              : bound
                ? t('已绑定')
                : configured
                  ? t('未绑定')
                  : t('未配置');
            return (
              <div key={p.key} className="profile-provider">
                <div>
                  <strong>{p.label}</strong>
                  <span className="form-hint">{statusText}</span>
                </div>
                {bound ? (
                  <button
                    type="button"
                    className="btn btn-outline"
                    style={{ whiteSpace: 'nowrap' }}
                    disabled={oauthBusy !== null}
                    onClick={() => requestOAuthUnbind(p.key, p.label)}
                  >
                    {oauthBusy === p.key ? t('处理中...') : t('解绑')}
                  </button>
                ) : (
                  <div className="profile-provider-action">
                    <button
                      type="button"
                      className="btn btn-primary"
                      style={{ whiteSpace: 'nowrap' }}
                      disabled={oauthBusy !== null || unknown || !configured}
                      title={configured ? undefined : t('该登录方式未配置，暂不可绑定')}
                      onClick={() => void handleOAuthBind(p.key)}
                    >
                      {oauthBusy === p.key ? t('跳转中...') : t('绑定')}
                    </button>
                    {!configured && (
                      <span className="form-hint">{t('该登录方式未配置，暂不可绑定')}</span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Card>
      </div>


        </div>
      </section>

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />
    </div>
  );
}
