import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { getToken } from '../api/auth-session';
import { formatDateTime } from '../lib/format';
import type { MembershipTier, UserSubscriptionItem } from '../types';
import { isMembershipTier } from '../lib/membership-tier';

type DisplayPlan = { name: string; start: number; expiry: number; tier?: MembershipTier };
type PlanState = { kind: 'loading' | 'error' } | { kind: 'ready'; plans: DisplayPlan[]; tier?: MembershipTier };

// This ranks display labels only. It neither changes a user's billing group
// nor decides which quota pool the gateway debits for a request.
function planRank(name: string): number {
  const title = name.trim().replace(/套餐$/, '').trim().toLowerCase();
  return title === 'pro' ? 2 : title === 'plus' ? 1 : 0;
}

export function currentDisplayPlan(plans: readonly DisplayPlan[], now: number, tier?: MembershipTier): DisplayPlan | undefined {
  return plans.filter((plan) => plan.start <= now && plan.expiry > now &&
    (tier === undefined || (tier === 'default' ? !plan.tier || plan.tier === 'default' : plan.tier === tier)))
    .sort((a, b) => (tier === undefined ? planRank(b.name) - planRank(a.name) : 0)
      || b.expiry - a.expiry || a.name.localeCompare(b.name))[0];
}

function displayPlans(rows: UserSubscriptionItem[], owner: string): DisplayPlan[] {
  return rows.flatMap((sub) => {
    if (!sub || sub.user_id !== owner || typeof sub.status !== 'string' || !Number.isSafeInteger(sub.start_time) || !Number.isSafeInteger(sub.end_time) || Math.abs(sub.end_time) > 8_640_000_000_000) {
      throw new Error();
    }
    if (sub.status !== 'active') return [];
    if (!Number.isSafeInteger(sub.amount_total) || sub.amount_total < 0
      || !Number.isSafeInteger(sub.amount_used) || sub.amount_used < 0) throw new Error();
    // Zero total is the server's unlimited-pool sentinel, not zero credits.
    if (sub.amount_total > 0 && sub.amount_used >= sub.amount_total) return [];
    return [{
      name: typeof sub.plan_name === 'string' ? sub.plan_name.trim() : '',
      start: sub.start_time,
      expiry: sub.end_time,
      tier: isMembershipTier(sub.membership_tier) ? sub.membership_tier : undefined,
    }];
  });
}

export default function ProfilePlanStatus({ owner }: { owner: string }): JSX.Element {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<PlanState>({ kind: 'loading' });
  const [retry, setRetry] = useState(0);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const session = getToken();
    let alive = true;
    let pending: AbortController | undefined;
    const updateClock = () => setNow(Math.floor(Date.now() / 1000));
    const read = async () => {
      if (!session || session !== getToken()) {
        if (alive) setState({ kind: 'error' });
        return;
      }
      pending?.abort();
      const request = new AbortController();
      pending = request;
      try {
        const res = await api.subscriptionSelf(request.signal);
        if (!alive || request.signal.aborted || session !== getToken()) return;
        if (res.success !== true || !Array.isArray(res.data)) throw new Error();
        const plans = displayPlans(res.data, owner);
        const tier = res.membership_tier;
        // Only truly absent metadata marks an old backend. Never infer a tier from
        // the plan name when an incompatible/new wire value is present.
        if ('membership_tier' in res && !isMembershipTier(tier)) throw new Error();
        updateClock();
        setState({ kind: 'ready', plans, tier });
      } catch {
        if (alive && !request.signal.aborted && session === getToken()) setState({ kind: 'error' });
      } finally {
        if (pending === request) pending = undefined;
      }
    };
    const onFocus = () => { updateClock(); void read(); };
    void read();
    window.addEventListener('focus', onFocus);
    // Requests made from another tab/device can exhaust a pool, and a pool
    // reset can restore it. Only refresh while this page is visible.
    const refresh = window.setInterval(() => { if (!document.hidden && !pending) void read(); }, 30_000);
    return () => {
      alive = false;
      pending?.abort();
      window.clearInterval(refresh);
      window.removeEventListener('focus', onFocus);
    };
  }, [owner, retry]);

  const tier = state.kind === 'ready' ? state.tier : undefined;
  const current = state.kind === 'ready' ? currentDisplayPlan(state.plans, now, tier) : undefined;
  const label = tier === 'plus' ? 'Plus' : tier === 'pro' ? 'Pro' : tier === 'default'
    ? t('普通用户') : current ? current.name || t('订阅套餐') : t('普通用户');
  useEffect(() => {
    if (!current) return;
    const wait = Math.max(0, current.expiry * 1000 - Date.now());
    const timer = window.setTimeout(() => {
      setNow(Math.floor(Date.now() / 1000));
      if (wait <= 2147483647 && tier !== undefined) {
        // The previous paid-tier evidence has just expired. Wait for the server
        // instead of briefly claiming either the old tier or a guessed fallback.
        if (tier !== 'default') setState({ kind: 'loading' });
        setRetry((value) => value + 1);
      }
    }, Math.min(wait, 2147483647));
    return () => window.clearTimeout(timer);
  }, [current, now, tier]);

  return (
    <div className="profile-plan-status" aria-label={t('当前套餐')}>
      <span className="profile-caption">{t('当前套餐')}</span>
      {state.kind === 'loading' ? <span role="status">{t('加载中…')}</span>
        : state.kind === 'error' ? <>
          <span role="status">{t('暂时无法读取套餐')}</span>
          <button type="button" className="btn btn-outline btn-sm" onClick={() => {
            setState({ kind: 'loading' });
            setRetry((value) => value + 1);
          }}>{t('重试')}</button>
        </> : <>
          <span className="profile-badge">{label}</span>
          {tier !== undefined && current?.name && current.name !== label &&
            <span className="profile-caption">{current.name}</span>}
          {current && <time className="profile-caption" dateTime={new Date(current.expiry * 1000).toISOString()}>
            {t('到期时间')} · {formatDateTime(current.expiry, i18n.language)}
          </time>}
        </>}
      <Link to="/wallet">{t('查看套餐')}</Link>
    </div>
  );
}
