import { readCheckinView, type CheckinView } from '../lib/checkin-eligibility';
import { readWalletQuota } from '../lib/wallet-quota';
import QuotaAmount from '../components/QuotaAmount';
import SubscriptionCompare, { type ComparePlan } from '../components/SubscriptionCompare';
import { useState, useEffect, useMemo, type FormEvent, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { isAdmin } from '../lib/utils';
import { api } from '../api';
import { getToken } from '../api/auth-session';
import { useToast } from '../components/Toast';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { Button, Card, Input, EmptyState, SkeletonCards, SkeletonTable } from '../components/ui';
import PageHeader from '../components/PageHeader';
import WalletCashback from './WalletCashback';
import { subscriptionOperationKey } from '../lib/storage-keys';
import { CreditCard, AlertTriangle } from 'lucide-react';
import { setQuotaPerYuan } from '../lib/quotaRate';
import { copyText } from '../lib/clipboard';
import { formatCurrency, formatDateTime, formatNumber } from '../lib/format';
import { readPaymentReturn, walletPathWithoutReturn } from '../lib/wallet-return';
import { WALLET_SECTIONS, walletOverflowPolicy, walletSectionAt, walletSectionHref, type WalletSection } from '../lib/wallet-workspace';
import {
  clearPendingSubscription,
  confirmsSubscription,
  isDefinitiveSubscriptionRejection,
  readPendingSubscription,
  savePendingSubscription,
  SubscriptionPurchaseConflict,
  withSubscriptionPurchaseLock,
  type PendingSubscriptionPurchase,
} from '../lib/subscription-purchase';
import WalletLedger from '../components/WalletLedger';
import WalletAutoRenew from '../components/WalletAutoRenew';
import WalletOrderPreview, { type WalletOrder } from './WalletOrderPreview';
import './Wallet.css';

type SectionRead = 'loading' | 'ready' | 'error';

interface WalletQuote {
  amount: number;
  pay_money: number;
  quota: number;
}

interface WalletUser {
  id?: string | number;
  email?: string;
  username?: string;
  quota?: number;
  used_quota?: number;
  /** 后端计算的可用余额（quota - used - reserved），优先于前端自算 */
  remaining?: number;
  wallet_balance?: { available_quota: string; reserved_quota: string };
  aff_count?: number;
  aff_quota?: number;
  aff_history_quota?: number;
}

interface CheckinState {
  enabled?: boolean;
  checked_today?: boolean;
  month_total?: number;
  count?: number;
}

interface EpayConfig {
  enabled?: boolean;
  pay_address?: string;
  min_topup?: number;
  /** 兑换倍率：1 元 = ? 额度（后端已兜底为有效值） */
  price?: number;
  amount_discount?: Record<string, number>;
  pay_methods?: string[];
  /** 预设充值档位（元） */
  amount_options?: number[];
  /** 外部充值链接（留空则不显示） */
  topup_link?: string;
}

/** 订阅套餐卡片数据（#85，对齐后端 /api/subscription/plans） */
interface SubPlan {
  id: string;
  name: string;
  price?: number;
  description?: string;
  duration_unit?: string;
  duration_value?: number;
  custom_seconds?: number;
  total_amount?: number;
  quota_reset_period?: string;
  allow_balance_pay?: boolean;
  allow_wallet_overflow?: boolean;
  block_same_plan_overlap?: boolean;
  upgrade_group?: string;
  sort_order?: number;
  /** 后端按精确套餐 ID 匹配后下发；缺失时不得宣传倍率/固定 30 天 */
  usage_pack_ratio?: number | null;
  [key: string]: unknown;
}

/** 我的订阅实例（#85，对齐后端 /api/subscription/self） */
interface MySubscription {
  id: string;
  user_id?: string;
  plan_id: string;
  amount_total: number;
  amount_used: number;
  amount_reserved?: number;
  billing_mode?: string;
  start_time: number;
  end_time: number;
  status: string;
  next_reset_time: number;
  upgrade_group?: string;
  plan_name?: string;
  plan_price?: number;
  [key: string]: unknown;
}

function walletAccountId(user: Pick<WalletUser, 'id'> | null | undefined): string | null {
  const id = user?.id;
  return typeof id === 'string' && id.trim() ? id
    : typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : null;
}

/** Only show a usage multiplier when the server explicitly matched the exact plan ID. */
function usagePackRatioText(ratio: unknown): string | null {
  return typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0 ? String(ratio) : null;
}

const WALLET_SECTION_LABELS: Record<WalletSection, string> = {
  overview: '钱包概览',
  topup: '充值中心',
  subscriptions: '我的订阅',
  bills: '账单中心',
  referrals: '邀请奖励',
};
export default function Wallet(): JSX.Element {
  const location = useLocation();
  const navigate = useNavigate();
  const section = walletSectionAt(location.search, location.hash);
  const sectionLink = (next: WalletSection) => walletSectionHref(next, location.search);
  const [me, setMe] = useState<WalletUser | null>(null);
  const [epay, setEpay] = useState<EpayConfig | null>(null);
  const [orders, setOrders] = useState<WalletOrder[]>([]);
  const [loading, setLoading] = useState(true);
  // 支付信息加载失败与服务暂未启用必须分开显示。
  const [epayFailed, setEpayFailed] = useState(false);
  const [accountFailed, setAccountFailed] = useState(false);
  // 订单是否加载失败：失败时显示错误态，不与「暂无订单」空态同时出现
  const [ordersFailed, setOrdersFailed] = useState(false);
  const [ordersLoading, setOrdersLoading] = useState(true);
  const orderSeqRef = useRef(0);
  const [paymentReturn, setPaymentReturn] = useState(() => readPaymentReturn(location.search));
  const [paymentCheck, setPaymentCheck] = useState<'idle' | 'checking' | 'updated' | 'unavailable'>('idle');
  const paymentRefreshInFlight = useRef(false);
  const addToast = useToast();
  const { t, i18n } = useTranslation();
  // 翻译函数引用在语言切换/资源异步就绪时会变；load 若直接依赖 t，会因 t 变化
  // 被重建、进而触发 effect 重跑（整页 7 个请求重发 + 骨架屏闪烁，测试里表现为
  // 错误态与骨架屏竞态）。用 ref 取最新 t，让 load 在语言变化时保持稳定。
  const tRef = useRef(t);
  /** FE-12：load 代次（首屏 vs 支付回跳刷新的竞态守卫） */
  const loadSeqRef = useRef(0);  tRef.current = t;

  // 邀请返利
  const [affCode, setAffCode] = useState('');
  const [inviteLoading, setInviteLoading] = useState(true);
  const [claiming, setClaiming] = useState(false);
  // 每日签到
  const [checkin, setCheckin] = useState<CheckinState | null>(null);
  const [checkinView, setCheckinView] = useState<CheckinView>({ kind: 'loading' });
  const checkinBusy = useRef(false);
  const checkinPane = useRef(false);
  const checkinSeq = useRef(0);
  const [checkingIn, setCheckingIn] = useState(false);

  const [amount, setAmount] = useState('10');
  const [method, setMethod] = useState('wxpay');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [quoteState, setQuoteState] = useState<{ key: string; value?: WalletQuote; failed?: boolean } | null>(null);
  const [quoteRevision, setQuoteRevision] = useState(0);
  const topupAmount = /^\d+$/.test(amount.trim()) && Number.isSafeInteger(Number(amount)) && Number(amount) > 0
    ? Number(amount) : null;
  const minTopup = epay?.min_topup || 1;
  const methods = epay?.pay_methods ?? [];
  const canQuote = Boolean(section === 'topup' && epay?.enabled && topupAmount !== null && topupAmount >= minTopup && methods.includes(method));
  const quoteKey = `${topupAmount}:${method}:${quoteRevision}`;
  const currentQuote = canQuote && quoteState?.key === quoteKey ? quoteState.value : undefined;
  const quoteFailed = quoteState?.key === quoteKey && quoteState?.failed;

  useEffect(() => {
    if (!canQuote || topupAmount === null) {
      setQuoteState(null);
      return undefined;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      void api.topupAmount(topupAmount).then((result) => {
        if (!active) return;
        const value = result.data;
        if (result.success !== true || !value || value.amount !== topupAmount || !Number.isFinite(value.pay_money) ||
            value.pay_money < 0.01 || !Number.isSafeInteger(Math.round(value.pay_money * 100)) ||
            !Number.isSafeInteger(value.quota) || value.quota <= 0) {
          setQuoteState({ key: quoteKey, failed: true });
        } else {
          setQuoteState({ key: quoteKey, value });
        }
      }).catch(() => { if (active) setQuoteState({ key: quoteKey, failed: true }); });
    }, 180);
    return () => { active = false; window.clearTimeout(timer); };
  }, [canQuote, quoteKey, topupAmount]);


  // 兑换码
  const [redeemCode, setRedeemCode] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  // 订阅（#85 套餐订阅化）
  const [subPlans, setSubPlans] = useState<SubPlan[]>([]);
  const [mySubs, setMySubs] = useState<MySubscription[]>([]);
  const [showOtherSubs, setShowOtherSubs] = useState(false);
  const [subscriptionRead, setSubscriptionRead] = useState<SectionRead>('loading');
  const [subscriptionClock, setSubscriptionClock] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const active = mySubs.filter((sub) => sub.status === 'active');
    if (!active.length) return;
    const update = () => setSubscriptionClock(Math.floor(Date.now() / 1000));
    const nextBoundary = active.flatMap((sub) => [sub.start_time, sub.end_time])
      .filter((boundary) => Number.isSafeInteger(boundary) && boundary > subscriptionClock)
      .reduce((next, boundary) => Math.min(next, boundary), Infinity);
    const timer = Number.isFinite(nextBoundary)
      ? window.setTimeout(update, Math.min(2_147_483_647, Math.max(0, nextBoundary * 1000 - Date.now())))
      : undefined;
    const onVisible = () => { if (!document.hidden) update(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', update);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', update);
    };
  }, [mySubs, subscriptionClock]);
  const [buyingSubId, setBuyingSubId] = useState<string | null>(null);
  const [subscriptionPurchaseError, setSubscriptionPurchaseError] = useState('');
  const [subscriptionStorage, setSubscriptionStorage] = useState<{
    accountId: string;
    pending: PendingSubscriptionPurchase | null;
    unavailable: boolean;
  } | null>(null);
  const subscriptionRunning = useRef(false);
  const currentSubscriptionAccount = useRef<string | null>(null);
  const accountId = walletAccountId(me);
  const currentSubscriptionStorage = subscriptionStorage?.accountId === accountId ? subscriptionStorage : null;
  const pendingSubscription = currentSubscriptionStorage?.pending ?? null;
  const refreshSubscriptionStorage = useCallback((id: string) => {
    if (currentSubscriptionAccount.current !== id) return;
    try {
      setSubscriptionStorage({ accountId: id, pending: readPendingSubscription(id), unavailable: false });
    } catch {
      setSubscriptionStorage({ accountId: id, pending: null, unavailable: true });
    }
  }, []);

  useEffect(() => {
    currentSubscriptionAccount.current = accountId;
    setSubscriptionPurchaseError('');
    if (accountId) refreshSubscriptionStorage(accountId);
    const onStorage = (event: StorageEvent): void => {
      if (accountId && (event.key === subscriptionOperationKey(accountId) || event.key === null)) {
        refreshSubscriptionStorage(accountId);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      currentSubscriptionAccount.current = null;
      window.removeEventListener('storage', onStorage);
    };
  }, [accountId, refreshSubscriptionStorage]);
  // 兑换码/充值表单内联错误（页面顶部 error 离表单太远，用户看不到）
  const [redeemError, setRedeemError] = useState('');
  const [topupError, setTopupError] = useState('');
  // 兑换码是不可逆消费，提交前二次确认
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);

  // 支付方式跟随后台配置：当前选中项不在可用列表里时切到第一个。
  useEffect(() => {
    if (!epay) return;
    const list = epay.pay_methods ?? [];
    if (list[0] && !list.includes(method)) setMethod(list[0]);
  }, [epay, method]);

  const loadOrders = useCallback(async () => {
    const loadSeq = loadSeqRef.current;
    const orderSeq = ++orderSeqRef.current;
    const token = getToken();
    const isCurrent = () => loadSeqRef.current === loadSeq
      && orderSeqRef.current === orderSeq && getToken() === token;
    setOrdersLoading(true);
    try {
      const response = await api.myOrders();
      if (!isCurrent()) return;
      const data = response?.success === true ? response.data : null;
      setOrdersFailed(!Array.isArray(data));
      if (Array.isArray(data)) {
        setOrders(data as unknown as WalletOrder[]);
      }
    } catch {
      if (isCurrent()) setOrdersFailed(true);
    } finally {
      if (isCurrent()) setOrdersLoading(false);
    }
  }, []);

  // Only balance and payment configuration determine whether checkout is ready.
  // Extra sections start alongside them, but never hold the whole wallet skeleton.
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const token = getToken();
    const isCurrent = () => loadSeqRef.current === seq && getToken() === token;
    setLoading(true);
    setPaymentCheck((previous) => previous === 'checking' ? 'idle' : previous);
    setQuoteRevision((version) => version + 1);
    setInviteLoading(true);
    setAffCode('');
    setSubscriptionRead('loading');
    setShowOtherSubs(false);
    setSubPlans([]);
    setMySubs([]);

    const critical = Promise.allSettled([api.getMe(), api.getEpayInfo()]);
    void loadOrders();

    let reportedOptionalFailure = false;
    const reportOptionalFailure = (): void => {
      if (!isCurrent() || reportedOptionalFailure) return;
      reportedOptionalFailure = true;
      addToast(tRef.current('部分数据加载失败，请刷新重试'), 'error');
    };

    void api.getAffCode().then((result) => {
      if (!isCurrent()) return;
      setAffCode(result?.success && typeof result.data === 'string' ? result.data.trim() : '');
    }).catch(reportOptionalFailure).finally(() => {
      if (isCurrent()) setInviteLoading(false);
    });

    // Complete both parts of the subscription workspace together, preventing an
    // initial stale entitlement read from racing an enabled purchase button.
    void Promise.allSettled([api.subscriptionPlans(), api.subscriptionSelf()]).then(([plans, subscriptions]) => {
      if (!isCurrent()) return;
      const planData = plans.status === 'fulfilled' && plans.value?.success === true ? plans.value.data : null;
      const subscriptionData = subscriptions.status === 'fulfilled' && subscriptions.value?.success === true
        ? subscriptions.value.data : null;
      if (Array.isArray(planData)) setSubPlans(planData as unknown as SubPlan[]);
      if (Array.isArray(subscriptionData)) setMySubs(subscriptionData as unknown as MySubscription[]);
      const failed = !Array.isArray(planData) || !Array.isArray(subscriptionData);
      setSubscriptionRead(failed ? 'error' : 'ready');
      if (failed) reportOptionalFailure();
    });

    const [account, payment] = await critical;
    if (!isCurrent()) return;
    const user = account.status === 'fulfilled' && account.value?.success === true ? account.value.data : null;
    const paymentReadable = payment.status === 'fulfilled' && payment.value?.success === true;
    const config = paymentReadable ? (payment.value.data as EpayConfig | null) : null;
    setAccountFailed(!user);
    setEpayFailed(!paymentReadable);
    setMe(user as WalletUser | null);
    setEpay(config);
    if (paymentReadable) setQuotaPerYuan(config?.price);
    setLoading(false);
  }, [addToast, loadOrders]);

  useEffect(() => {
    void load();
    return () => { loadSeqRef.current += 1; };
  }, [load]);

  useEffect(() => {
    const { pathname, search, hash, state } = location;
    if (!new URLSearchParams(search).has('pay')) return;
    const hint = readPaymentReturn(search);
    if (hint) setPaymentReturn(hint);
    const cleaned = walletPathWithoutReturn(pathname, search, hash);
    // A bare return opens the bills workspace; known legacy anchors and explicit
    // tabs still determine the destination and unrelated parameters survive.
    const next = hint && walletSectionAt(search, hash) === 'bills'
      && hash !== '#wallet-orders' && !new URLSearchParams(search).has('tab')
      ? walletSectionHref('bills', search) + hash
      : cleaned;
    void navigate(next, { replace: true, state });
  }, [location, navigate]);

  // Only re-read authenticated balance and orders. Never retry the payment or
  // infer which order belongs to this return from an unrelated paid order.
  const refreshPayment = async (): Promise<void> => {
    if (paymentRefreshInFlight.current || loading) return;
    paymentRefreshInFlight.current = true;
    const seq = loadSeqRef.current;
    const orderSeq = ++orderSeqRef.current;
    const token = getToken();
    const isCurrent = () => seq === loadSeqRef.current && getToken() === token;
    setPaymentCheck('checking');
    try {
      const [account, list] = await Promise.allSettled([api.getMe(), api.myOrders()]);
      if (!isCurrent()) return;
      const balance = account.status === 'fulfilled' && account.value?.success !== false
        ? account.value?.data : null;
      const refreshed = list.status === 'fulfilled' && list.value?.success === true
        ? list.value?.data : null;
      if (balance) {
        setMe(balance as WalletUser);
        setAccountFailed(false);
      }
      if (orderSeq === orderSeqRef.current) {
        setOrdersLoading(false);
        if (Array.isArray(refreshed)) {
          setOrders(refreshed as unknown as WalletOrder[]);
          setOrdersFailed(false);
        } else if (ordersLoading) {
          // A superseded initial read can no longer verify this list.
          setOrdersFailed(true);
        }
      }
      setPaymentCheck(balance && Array.isArray(refreshed) ? 'updated' : 'unavailable');
    } catch {
      if (isCurrent()) {
        if (orderSeq === orderSeqRef.current && ordersLoading) {
          setOrdersLoading(false);
          setOrdersFailed(true);
        }
        setPaymentCheck('unavailable');
      }
    } finally {
      paymentRefreshInFlight.current = false;
    }
  };

  // 与后端 topup_quota 对齐：**折扣只影响实付金额**，到账按面值折算
  // （充 100 打 9 折 = 付 90、到账仍按 100 元 × price）。两边都乘折扣会让
  // 档位越大到账越少，优惠名不副实。
  // 兑换倍率：1 元 = ? 额度。后端 `/api/epay/info` 已回落成有效值，
  // 这里再兜一层，避免配置异常时页面显示 0/NaN。
  const rate = (): number => (Number(epay?.price) > 0 ? Number(epay?.price) : 200);

  /** 额度 → 元（与全局展示口径一致）。 */
  const yuanOf = (quota: number): number => Number(((Number(quota) || 0) / rate()).toFixed(2));

  /** 金额（两位小数 + 千分位，币种/locale 走统一出口，不再写死 ¥ + zh-CN）。 */
  const fmtYuan = (yuan: number): string => formatCurrency(Number(yuan) || 0, i18n.language, 'CNY');

  /** 额度数（整数 + 千分位 + 单位）。 */
  const fmtQuotaUnit = (quota: number): string =>
    `${formatNumber(Math.max(0, Math.round(Number(quota) || 0)), i18n.language)} ${t('额度')}`;

  /** 「额度（≈¥金额）」双显示。 */
  const fmtQuotaBoth = (quota: number): string => `${fmtQuotaUnit(quota)}（≈${fmtYuan(yuanOf(quota))}）`;

  const handleTopup = async () => {
    if (!currentQuote || topupAmount === null || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setTopupError('');
    try {
      const res = await api.topup(topupAmount, method, {
        pay_money_cents: Math.round(currentQuote.pay_money * 100),
        quota: currentQuote.quota,
      });
      const data = (res?.data ?? {}) as Record<string, unknown> & { url?: string };
      const params: Record<string, string> = {};
      for (const [k, v] of Object.entries(data)) {
        if (k !== 'url') params[k] = String(v);
      }
      const url: string | undefined = data.url;
      if (!url) {
        setTopupError(t('暂时无法打开支付页面。请先核对订单；如已付款，请勿重复支付。'));
        setSubmitting(false);
        return;
      }
      // 构造表单并提交（易支付网关要求 POST 表单跳转）
      const formEl = document.createElement('form');
      formEl.method = 'POST';
      formEl.action = url;
      for (const [k, v] of Object.entries(params)) {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = k;
        input.value = String(v);
        formEl.appendChild(input);
      }
      document.body.appendChild(formEl);
      formEl.submit();
    } catch (err) {
      if (typeof err === 'object' && err && 'status' in err && err.status === 409) {
        setQuoteRevision((revision) => revision + 1);
        setTopupError(t('充值试算已变化，请确认新的实付与到账额度。'));
      } else {
        setTopupError(t('暂时无法打开支付页面。请先核对订单；如已付款，请勿重复支付。'));
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  /** Keep one durable operation per verified account until its outcome is certain. */
  const submitSubscription = async (id: string, planId: string, retryOperationId?: string): Promise<void> => {
    if (subscriptionRunning.current || currentSubscriptionAccount.current !== id) return;
    const session = getToken();
    const isSameAccount = (): boolean => currentSubscriptionAccount.current === id && getToken() === session;
    subscriptionRunning.current = true;
    setBuyingSubId(planId);
    setSubscriptionPurchaseError('');
    try {
      const started = await withSubscriptionPurchaseLock(id, async () => {
        // Cross-tab sign-out or an account change while the confirmation was
        // open must not send a purchase under another account's credentials.
        let verified: Awaited<ReturnType<typeof api.getMe>>;
        try {
          verified = await api.getMe();
        } catch {
          if (isSameAccount()) setSubscriptionPurchaseError(t('无法核对当前账户，未提交订阅购买。请刷新钱包后重试。'));
          return;
        }
        if (!isSameAccount() || !verified.success || walletAccountId(verified.data) !== id) {
          if (currentSubscriptionAccount.current === id) {
            setSubscriptionPurchaseError(t('无法核对当前账户，未提交订阅购买。请刷新钱包后重试。'));
          }
          return;
        }

        let operation: PendingSubscriptionPurchase;
        try {
          operation = savePendingSubscription(id, planId, retryOperationId);
          refreshSubscriptionStorage(id);
        } catch (error) {
          refreshSubscriptionStorage(id);
          if (isSameAccount()) {
            setSubscriptionPurchaseError(t(error instanceof SubscriptionPurchaseConflict
              ? '本设备已有其他购买操作，请先核对该操作。'
              : '无法保存订阅购买记录，未提交购买。请先恢复浏览器存储或联系管理员。'));
          }
          return;
        }

        const finalizeLocalOperation = (): void => {
          try {
            clearPendingSubscription(id, operation.operation_id);
          } catch {
            // Keeping the same ID is safe even after a verified response.
          }
          refreshSubscriptionStorage(id);
        };
        const controller = new AbortController();
        const deadline = window.setTimeout(() => controller.abort(), 30_000);
        try {
          const result = await api.subscriptionBalancePay(operation.plan_id, operation.operation_id, controller.signal);
          if (!confirmsSubscription(result, operation, id)) {
            if (isSameAccount()) setSubscriptionPurchaseError(t('暂时无法确认订阅购买结果。请使用原操作继续核对，不要发起新购买。'));
            return;
          }
          finalizeLocalOperation();
          if (!isSameAccount()) return;
          addToast(t('订阅购买成功'));
          const [meRes, subsRes] = await Promise.all([
            api.getMe().catch(() => null),
            api.subscriptionSelf().catch(() => null),
          ]);
          if (!isSameAccount()) return;
          if (meRes?.success && walletAccountId(meRes.data) === id) setMe(meRes.data as WalletUser);
          if (subsRes?.success && Array.isArray(subsRes.data)) setMySubs(subsRes.data as unknown as MySubscription[]);
        } catch (error) {
          if (isDefinitiveSubscriptionRejection(error)) {
            finalizeLocalOperation();
            if (isSameAccount()) {
              setSubscriptionPurchaseError(error instanceof Error ? error.message : t('订阅购买未提交，请检查余额和套餐。'));
            }
          } else if (isSameAccount()) {
            const conflict = !!error && typeof error === 'object' && 'status' in error && error.status === 409;
            setSubscriptionPurchaseError(t(conflict
              ? '订阅操作与服务器记录冲突。请保留原操作编号，勿发起新购买；持续冲突请联系管理员。'
              : '暂时无法确认订阅购买结果。请使用原操作继续核对，不要发起新购买。'));
          }
        } finally {
          window.clearTimeout(deadline);
        }
      });
      if (!started && isSameAccount()) {
        refreshSubscriptionStorage(id);
        setSubscriptionPurchaseError(t('另一标签页正在处理此账户的订阅，请稍后核对结果。'));
      }
    } catch {
      if (isSameAccount()) {
        setSubscriptionPurchaseError(t('暂时无法确认订阅购买结果。请使用原操作继续核对，不要发起新购买。'));
      }
    } finally {
      subscriptionRunning.current = false;
      setBuyingSubId(null);
    }
  };

  const samePlanRenewalRule = t('同一个套餐须等额度实际用完或到期才可续购。预占额度不算用完；不同套餐各自计时。');
  const handleBuySubscription = (p: SubPlan) => {
    if (subscriptionRead !== 'ready' || !accountId || !currentSubscriptionStorage || currentSubscriptionStorage.unavailable || pendingSubscription) return;
    const rate = epay?.price;
    const raw = typeof rate === 'number' && rate > 0 && typeof p.price === 'number' && p.price >= 0
      ? rate * p.price : NaN;
    // Same rounding as the current wallet endpoint, but the administrator can
    // change the conversion rate; the server still authorizes the purchase.
    const estimatedDebit = Math.trunc(raw > 0 ? raw + 0.999999 : raw);
    const usageRatio = usagePackRatioText(p.usage_pack_ratio);
    const existingPacks = mySubs
      .filter((sub) => (sub.user_id == null || sub.user_id === accountId)
        && sub.status === 'active'
        && Number.isSafeInteger(sub.start_time) && Number.isSafeInteger(sub.end_time)
        && sub.start_time <= subscriptionClock && subscriptionClock < sub.end_time)
      .sort((a, b) => a.end_time - b.end_time || a.start_time - b.start_time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    setConfirmState({
      title: t('确认购买订阅'),
      message: (
        <>
          {t('即将以余额购买订阅「{{name}}」，将从余额扣费，订阅期间消耗优先走订阅配额池。', { name: p.name })}
          {p.description && <><br />{p.description}</>}
          <br />{t('本次有效期')}：{fmtSubDuration(p)}
          <br />{t('每次购买单独计时，不会延长已有套餐的到期时间。')}
          {usageRatio !== null && <><br />{t('用量计费倍率：×{{ratio}}', { ratio: usageRatio })}</>}
          {usageRatio !== null && <><br />{t('本套餐每次购买为独立额度包，自购买生效起 30 天有效。')}</>}
          <br />{t('已有额度包保留至原到期时间，不合并、不清空、不延长。')}
          {existingPacks.map((pack) => {
            const valid = typeof pack.amount_total === 'number' && Number.isSafeInteger(pack.amount_total) && pack.amount_total >= 0
              && typeof pack.amount_used === 'number' && Number.isSafeInteger(pack.amount_used) && pack.amount_used >= 0;
            const packRemaining = !valid ? '—'
              : pack.amount_total === 0 ? t('不限')
                : fmtQuotaUnit(Math.max(0, pack.amount_total - pack.amount_used));
            return <span key={pack.id}><br />{t('现有额度包：{{name}} · 剩余 {{remaining}}，到期 {{expiry}}', {
              name: pack.plan_name || pack.plan_id,
              remaining: packRemaining,
              expiry: formatDateTime(pack.end_time, i18n.language),
            })}</span>;
          })}
          {p.block_same_plan_overlap === true && <><br />{samePlanRenewalRule}</>}
          {p.upgrade_group && <><br />{t('购买后用户组')}：{p.upgrade_group}</>}
          {p.total_amount ? <><br />{t('订阅总配额')}：{fmtQuotaBoth(p.total_amount)}</> : null}
          <br />{t(walletOverflowPolicy(p.allow_wallet_overflow))}
          <br />{t('购买不会自动续费。如需续费，请在「自动续费」中主动确认；自动续费仅从钱包扣款，不会自动充值。')}
          <br />{t('售价')}：{fmtYuan(Number(p.price || 0))}
          {Number.isSafeInteger(estimatedDebit) && <>
            <br />{t('预计扣除钱包额度：{{amount}}（以提交时为准）', {
              amount: formatNumber(estimatedDebit, i18n.language),
            })}
          </>}
        </>
      ),
      confirmText: t('确认购买'),
      onConfirm: () => submitSubscription(accountId, p.id),
    });
  };

  const handleRetrySubscription = (operation: PendingSubscriptionPurchase) => {
    if (!accountId) return;
    const plan = subPlans.find((p) => p.id === operation.plan_id);
    setConfirmState({
      title: t('继续核对原订阅购买'),
      message: (
        <>
          {t('继续使用原操作编号核对「{{name}}」。如原请求未执行，此次可能完成原购买。', {
            name: plan?.name ?? operation.plan_id,
          })}
          {plan ? <>
            <br />{t('当前售价')}：{fmtYuan(Number(plan.price || 0))}
            <br />{t(walletOverflowPolicy(plan.allow_wallet_overflow))}
          </> : null}
        </>
      ),
      confirmText: t('确认继续'),
      onConfirm: () => submitSubscription(accountId, operation.plan_id, operation.operation_id),
    });
  };

  const refreshCheckin = useCallback(async (confirmed = false) => {
    const seq = ++checkinSeq.current;
    const token = getToken();
    const current = () => seq === checkinSeq.current && token === getToken();
    setCheckinView({ kind: confirmed ? 'checked' : 'loading' });
    try {
      const response = await api.checkinStatus({ eligibility: true, skipAuthRedirect: true });
      if (!current()) return;
      setCheckin(response?.success === true && response.data?.enabled === true ? response.data as CheckinState : null);
      setCheckinView(confirmed ? { kind: 'checked' } : readCheckinView(response));
    } catch {
      if (current()) setCheckinView({ kind: confirmed ? 'checked' : 'error' });
    }
  }, []);

  useEffect(() => {
    if (section !== 'overview') return;
    checkinPane.current = true;
    const onFocus = () => { if (!checkinBusy.current) void refreshCheckin(); };
    onFocus();
    window.addEventListener('focus', onFocus);
    return () => {
      checkinPane.current = false;
      checkinSeq.current += 1;
      window.removeEventListener('focus', onFocus);
    };
  }, [section, refreshCheckin]);

  const handleCheckin = async () => {
    if (section !== 'overview' || checkinBusy.current || checkinView.kind !== 'ready') return;
    const token = getToken();
    const seq = ++checkinSeq.current;
    const same = () => seq === checkinSeq.current && token === getToken();
    let confirmed = false;
    checkinBusy.current = true;
    setCheckingIn(true);
    setCheckinView({ kind: 'loading' });
    try {
      const result = await api.doCheckin({ skipAuthRedirect: true });
      if (!same()) return;
      const awarded = result.data?.quota_awarded;
      if (result.success === true && typeof awarded === 'number' && Number.isSafeInteger(awarded) && awarded > 0) {
        confirmed = true;
        addToast(`${t('签到成功，获得')} ${fmtQuotaBoth(awarded)}`);
      } else {
        addToast(t('未能确认签到结果，请稍后重试。'), 'error');
      }
    } catch {
      if (same()) addToast(t('未能确认签到结果，请稍后重试。'), 'error');
    } finally {
      if (same()) {
        const loadSeq = loadSeqRef.current;
        await Promise.all([
          api.getMe().then((response) => {
            if (token === getToken() && loadSeq === loadSeqRef.current && response?.success === true && response.data) {
              setMe(response.data as WalletUser);
            }
          }).catch(() => {}),
          refreshCheckin(confirmed),
        ]);
      } else if (token === getToken() && checkinPane.current) {
        await refreshCheckin();
      }
      checkinBusy.current = false;
      setCheckingIn(false);
    }
  };

  /** 复制邀请链接（注册页读 ?aff= 参数自动填入邀请码）。
   *  FE-27：走 lib/clipboard 的 copyText（含非安全上下文降级）。 */
  const inviteLink = affCode ? `${window.location.origin}/register?aff=${encodeURIComponent(affCode)}` : '';
  const copyInviteLink = async (): Promise<void> => {
    if (!inviteLink) return;
    const ok = await copyText(inviteLink);
    addToast(ok ? t('邀请链接已复制') : t('复制失败，请手动选中复制'), ok ? 'success' : 'error');
  };

  /** 领取邀请奖励：aff_quota 全额划转到可用配额 */
  const claimAff = async () => {
    setClaiming(true);
    try {
      const res = await api.affTransfer();
      const transferred = (res?.data as { transferred?: unknown } | null)?.transferred;
      if (res?.success !== true || typeof transferred !== 'number' || !Number.isSafeInteger(transferred) || transferred < 0) {
        addToast(t('暂时无法确认是否领取成功，请刷新后核对余额和奖励记录。'), 'error');
        return;
      }
      if (transferred > 0) {
        addToast(`${t('已领取')} ${fmtQuotaBoth(transferred)}`);
      } else {
        addToast(t('暂无可领取的邀请奖励'));
      }
      const meRes = await api.getMe();
      if (meRes) setMe(meRes.data as WalletUser | null);
    } catch {
      addToast(t('暂时无法确认是否领取成功，请刷新后核对余额和奖励记录。'), 'error');
    } finally {
      setClaiming(false);
    }
  };

  // 兑换码兑换（放在 loading 早退之前，保证 hooks 与事件处理函数定义顺序稳定）
  const handleRedeem = async () => {
    if (!redeemCode.trim()) {
      setRedeemError(t('请输入兑换码'));
      return;
    }
    setRedeeming(true);
    setRedeemError('');
    try {
      const res = await api.redeem(redeemCode.trim());
      const data = res?.data as { quota?: unknown; replayed?: unknown; plan_id?: string } | undefined;
      if (res?.success !== true) {
        setRedeemError(t('暂时无法确认兑换结果。请先核对余额，再用同一账号核对原兑换码。'));
        return;
      }
      if (data?.plan_id) {
        addToast(data.replayed ? t('该订阅已领取，请查看我的订阅。') : t('订阅兑换成功'));
        const subs = await api.subscriptionSelf().catch(() => null);
        if (subs?.success && Array.isArray(subs.data)) setMySubs(subs.data as unknown as MySubscription[]);
      } else if (data?.replayed === true) {
        addToast(t('此兑换码已兑换，请查看余额和额度流水。'));
      } else if (typeof data?.quota === 'number' && Number.isSafeInteger(data.quota) && data.quota > 0) {
        addToast(t('兑换成功，已到账 {{amount}}。', { amount: fmtQuotaUnit(data.quota) }));
      } else {
        addToast(t('兑换成功'));
      }
      setRedeemCode('');
      // 刷新账户信息
      const meRes = await api.getMe();
      if (meRes) setMe(meRes.data as WalletUser | null);
    } catch (err) {
      const invalid = err && typeof err === 'object' && 'status' in err && err.status === 400;
      setRedeemError(t(invalid
        ? '兑换码不可用，请核对后再试。'
        : '暂时无法确认兑换结果。请先核对余额，再用同一账号核对原兑换码。'));
    } finally {
      setRedeeming(false);
    }
  };

  const workspaceNav = (
    <nav className="wallet-workspace-nav" aria-label={t('个人钱包')}>
      {WALLET_SECTIONS.map((id) => (
        <Link key={id} to={sectionLink(id)} aria-current={section === id ? 'page' : undefined}>
          {t(WALLET_SECTION_LABELS[id])}
        </Link>
      ))}
    </nav>
  );

  // Only the server can identify active reservations in the available balance.
  const { available: remaining, estimateInput: remainingForEstimate } = readWalletQuota(me ?? undefined);
  // 预设档位以后台 `amount_options` 为准（与 /api/epay/info 下发一致），
  // 旧实现写死 [10,50,100,500]，后台改了档位页面不联动。
  const amountPresets =
    epay?.amount_options && epay.amount_options.length > 0
      ? epay.amount_options
      : [10, 20, 50, 100, 200, 500];

  // 订阅展示辅助（#85）
  const fmtSubDuration = (p: SubPlan): string => {
    if (p.duration_unit === 'custom') {
      const s = Number(p.custom_seconds || 0);
      if (s <= 0) return '—';
      if (s % 86400 === 0) return `${s / 86400} ${t('天')}`;
      if (s % 3600 === 0) return `${s / 3600} ${t('小时')}`;
      return `${s} ${t('秒')}`;
    }
    const unitMap: Record<string, string> = { year: t('年'), month: t('个月'), day: t('天'), hour: t('小时') };
    const v = Number(p.duration_value || 0);
    if (v <= 0) return '—';
    return `${v} ${unitMap[p.duration_unit || 'month'] || ''}`;
  };

  const fmtResetPeriod = (period: string | undefined): string => {
    const map: Record<string, string> = {
      never: t('不重置'),
      daily: t('每日重置'),
      weekly: t('每周重置'),
      monthly: t('每月重置'),
      custom: t('周期重置'),
    };
    return period && Object.prototype.hasOwnProperty.call(map, period) ? map[period] : t('重置规则未明确');
  };

  /** 「对比套餐」用的投影视图：字段全部来自真实套餐，缺失项渲染为「—」。 */
  const comparePlans = useMemo<ComparePlan[]>(() => subPlans.map((p) => ({
    id: p.id,
    name: p.name,
    price: p.price === undefined ? undefined : Number(p.price),
    durationText: fmtSubDuration(p),
    quotaText: p.total_amount
      ? `${fmtQuotaUnit(p.total_amount)}（≈${fmtYuan(yuanOf(p.total_amount))}）`
      : t('不限'),
    resetText: fmtResetPeriod(p.quota_reset_period),
    usageRatioText: usagePackRatioText(p.usage_pack_ratio),
    upgradeGroup: p.upgrade_group,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅这些真实字段驱动
  })), [subPlans, t, i18n.language]);

  const subStatusBadge = (s: MySubscription): { cls: string; text: string } => {
    const neutral = 'badge badge-neutral';
    if (s.status === 'cancelled') return { cls: neutral, text: t('已取消') };
    if (s.status === 'expired') return { cls: neutral, text: t('已到期') };
    if (s.status !== 'active' || !Number.isSafeInteger(s.start_time) || !Number.isSafeInteger(s.end_time)) {
      return { cls: neutral, text: t('状态未知') };
    }
    if (s.end_time <= subscriptionClock) return { cls: neutral, text: t('已到期') };
    if (s.start_time > subscriptionClock) return { cls: neutral, text: t('未开始') };
    if (!Number.isSafeInteger(s.amount_total) || s.amount_total < 0 ||
        !Number.isSafeInteger(s.amount_used) || s.amount_used < 0) {
      return { cls: neutral, text: t('状态未知') };
    }
    if (s.amount_total > 0 && s.amount_used >= s.amount_total) {
      return { cls: neutral, text: s.amount_reserved === 0 ? t('额度已用完') : t('暂无可用额度') };
    }
    return { cls: 'badge badge-success', text: t('生效中') };
  };

  // Changing a top-up or redemption input should not re-sort account history.
  const { currentPacks, otherPacks } = useMemo(() => {
    const currentPacks: MySubscription[] = [];
    const otherPacks: MySubscription[] = [];
    for (const sub of mySubs) {
      // Older self endpoints can return mixed records. Keep the account guard.
      if (sub.user_id != null && sub.user_id !== accountId) continue;
      const active = sub.status === 'active'
        && Number.isSafeInteger(sub.start_time) && Number.isSafeInteger(sub.end_time)
        && sub.start_time <= subscriptionClock && subscriptionClock < sub.end_time;
      (active ? currentPacks : otherPacks).push(sub);
    }
    currentPacks.sort((a, b) => a.end_time - b.end_time || a.start_time - b.start_time
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { currentPacks, otherPacks };
  }, [mySubs, accountId, subscriptionClock]);
  const quotaValue = (value: number | undefined) => value !== undefined && Number.isSafeInteger(value) && value >= 0;
  const packMode = (mode?: string) => mode === 'count' ? t('按次计费')
    : mode === '' || mode === 'token' ? t('按量计费') : t('未知');

  // 资产概览的额度包汇总：只统计当前有效的额度包（与下方表格同一口径），
  // 任何字段不合法时不做猜测，整项显示「—」。
  const packOverview = useMemo(() => {
    if (subscriptionRead !== 'ready') {
      return { ready: false, count: null as number | null, remaining: 0, unlimited: false, invalid: false, nearest: null as number | null };
    }
    let remaining = 0;
    let unlimited = false;
    let invalid = false;
    let nearest: number | null = null;
    for (const sub of currentPacks) {
      const valid = quotaValue(sub.amount_total) && quotaValue(sub.amount_used);
      if (!valid) {
        invalid = true;
        continue;
      }
      if (sub.amount_total === 0) {
        unlimited = true;
      } else {
        remaining += Math.max(0, sub.amount_total - sub.amount_used);
      }
      if (Number.isSafeInteger(sub.end_time) && (nearest === null || sub.end_time < nearest)) {
        nearest = sub.end_time;
      }
    }
    return { ready: true, count: currentPacks.length, remaining, unlimited, invalid, nearest };
  }, [currentPacks, subscriptionRead]);
  const packOverviewRemaining = !packOverview.ready
    ? (subscriptionRead === 'loading' ? '…' : '—')
    : packOverview.count === 0 || packOverview.invalid
      ? '—'
      : packOverview.unlimited
        ? (packOverview.remaining > 0 ? `${fmtQuotaUnit(packOverview.remaining)} + ${t('不限')}` : t('不限'))
        : fmtQuotaUnit(packOverview.remaining);

  // 关键请求失败（支付信息 / 账户信息）→ 错误态（横幅 + 重试），
  // 不能落到下方「未配置易支付」分支把故障误报成未启用。
  const criticalFailed = epayFailed || accountFailed;

  return (
    <div>
      <PageHeader
        title={t('个人钱包')}
        subtitle={t('查看当前账户额度、订单和订阅')}
      />

      {workspaceNav}

      {loading ? <>
        <SkeletonCards count={3} />
        <SkeletonTable columns={6} rows={6} />
      </> : <>
      {paymentReturn && (
        <div className="wallet-payment-return">
          <p role="status">
            {paymentCheck === 'updated'
              ? t('已刷新余额和订单。请核对本次订单状态。')
              : paymentCheck === 'unavailable'
                ? t('暂时无法刷新余额或订单。请重试，先不要重复支付。')
                : paymentReturn === 'returned'
                  ? t('已返回钱包。请先核对订单状态，不要重复支付。')
                  : t('未能从支付页确认结果。如已付款，请先核对订单，不要重复支付。')}
          </p>
          <div className="wallet-payment-return-actions">
            <Button variant="outline" size="sm" disabled={paymentCheck === 'checking'} onClick={() => void refreshPayment()}>
              {t(paymentCheck === 'checking' ? '加载中…' : '刷新余额和订单')}
            </Button>
            <Link to={sectionLink('bills')}>{t('查看我的订单')}</Link>
            <Button variant="ghost" size="sm" disabled={paymentCheck === 'checking'} onClick={() => setPaymentReturn(null)}>{t('关闭')}</Button>
          </div>
        </div>
      )}

      {isAdmin() ? <p className="wallet-note"><Link to="/orders-admin">{t('查看平台订单管理')}</Link></p> : null}
      {me ? (
        <Card title={t('资产概览')} bodyClassName="wallet-account">
          <div className="wallet-summary-row">
            <div>
              <div className="wallet-label">{t('当前账户')}</div>
              <div className="wallet-value-18">{me.email || '—'}</div>
            </div>
            <div>
              <div className="wallet-label">{t('钱包可用额度')}</div>
              <div className="wallet-value-22 wallet-accent"><QuotaAmount value={remaining} unit showExact /></div>
              {remainingForEstimate !== undefined && epay && typeof epay.price === 'number' && epay.price > 0 ? (
                <div className="wallet-sub">{t('按当前倍率估算：{{amount}}，非现金余额', { amount: fmtYuan(yuanOf(remainingForEstimate)) })}</div>
              ) : null}
            </div>
            <div>
              <div className="wallet-label">{t('已用额度')}</div>
              <div className="wallet-value-16"><QuotaAmount value={me.used_quota} unit /></div>
            </div>
          </div>
          <div className="wallet-asset-facts">
            <div className="wallet-asset-fact">
              <span className="wallet-label">{t('生效额度包')}</span>
              <span className="wallet-asset-value">
                {packOverview.count === null
                  ? (subscriptionRead === 'loading' ? '…' : '—')
                  : t('{{count}} 个', { count: packOverview.count })}
              </span>
            </div>
            <div className="wallet-asset-fact">
              <span className="wallet-label">{t('套餐剩余额度')}</span>
              <span className="wallet-asset-value wallet-accent">{packOverviewRemaining}</span>
            </div>
            <div className="wallet-asset-fact">
              <span className="wallet-label">{t('最近到期')}</span>
              <span className="wallet-asset-value">
                {packOverview.nearest !== null ? formatDateTime(packOverview.nearest, i18n.language) : '—'}
              </span>
            </div>
            <div className="wallet-asset-fact wallet-asset-rule">
              <span className="wallet-label">{t('扣费规则')}</span>
              <span className="wallet-sub">{t('优先从生效中的套餐额度包扣减；套餐额度包用尽后是否回退钱包余额，以对应套餐规则为准。套餐额度包不计入钱包可用额度。')}</span>
            </div>
          </div>
        </Card>
      ) : null}

      {(section === 'overview' || section === 'subscriptions') && accountId && (
        <Card title={t('当前套餐额度包')}>
          <p className="wallet-note">{t('每笔额度单独列出，按到期时间排列，不计入钱包余额；已过期额度包不计入当前可用额度，也不显示为当前额度包。')}</p>
          {subscriptionRead === 'loading' ? <p role="status">{t('加载中…')}</p> : null}
          {subscriptionRead === 'error' && !currentPacks.length ? <p role="alert">{t('部分数据加载失败，请刷新重试')}</p> : null}
          {subscriptionRead === 'ready' && !currentPacks.length ? <p>{t('当前没有有效套餐额度包。')}</p> : null}
          {currentPacks.length > 0 && <div className="table-wrapper table-wrapper-scroll">
            <table className="dense-table wallet-pack-table" aria-label={t('当前套餐额度包')}>
              <thead><tr>
                <th>{t('套餐')}</th><th>{t('剩余额度')}</th><th>{t('用量明细')}</th>
                <th>{t('到期时间')}</th><th>{t('状态')}</th>
              </tr></thead>
              <tbody>{currentPacks.map((sub) => {
                const valid = quotaValue(sub.amount_total) && quotaValue(sub.amount_used);
                const reserved = sub.amount_reserved;
                const split = reserved !== undefined && quotaValue(reserved) && reserved <= sub.amount_used;
                const badge = subStatusBadge(sub);
                return (
                  <tr key={sub.id}>
                    <th scope="row">
                      <span>{sub.plan_name || sub.plan_id}</span>
                      <small className="wallet-unit-sub">{t('订阅编号')}：<code>{sub.id}</code></small>
                      <small className="wallet-unit-sub">{packMode(sub.billing_mode)}</small>
                    </th>
                    <td className="wallet-pack-remaining" data-label={t('剩余额度')}>{!valid ? '—' : sub.amount_total === 0 ? t('不限') : fmtQuotaUnit(Math.max(0, sub.amount_total - sub.amount_used))}</td>
                    <td data-label={t('用量明细')}>{valid ? <>
                      <span>{split ? t('已结算用量') : t('已用（含预占）')}：{fmtQuotaUnit(split ? sub.amount_used - reserved : sub.amount_used)}</span>
                      {split && <small className="wallet-unit-sub">{t('预占额度')}：{fmtQuotaUnit(reserved)}</small>}
                      <small className="wallet-unit-sub">{t('订阅总配额')}：{sub.amount_total === 0 ? t('不限') : fmtQuotaUnit(sub.amount_total)}</small>
                    </> : '—'}</td>
                    <td data-label={t('到期时间')}>
                      {formatDateTime(sub.end_time, i18n.language)}
                      {sub.next_reset_time > 0 && <small className="wallet-unit-sub">{t('下次重置')}：{formatDateTime(sub.next_reset_time, i18n.language)}</small>}
                    </td>
                    <td data-label={t('状态')}><span className={badge.cls}>{badge.text}</span></td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>}
          {currentPacks.some((sub) => {
            const valid = quotaValue(sub.amount_total) && quotaValue(sub.amount_used);
            const reserved = sub.amount_reserved;
            return valid && !(reserved !== undefined && quotaValue(reserved) && reserved <= sub.amount_used);
          }) && <p className="wallet-note">{t('部分旧额度包未提供预占拆分，其中的「已用（含预占）」可能包含在途预占。')}</p>}
        </Card>
      )}

      {criticalFailed ? (
        <Card>
          <EmptyState
            message={t('钱包数据加载失败，请检查网络后重试。')}
            icon={<AlertTriangle size={32} strokeWidth={1.6} aria-hidden="true" />}
            action={
              <Button variant="outline" size="sm" onClick={() => void load()}>
                {t('重试')}
              </Button>
            }
          />
        </Card>
      ) : null}

      {section !== 'subscriptions' && pendingSubscription && (
        <p role="status">
          {t('有一笔订阅购买待核对，请勿重复购买。')}{' '}
          <Link to={sectionLink('subscriptions')}>{t('我的订阅')}</Link>
        </p>
      )}

      {section === 'overview' && <>
      {/* 每日签到卡片（对齐 new-api CheckinCard；未启用时不渲染） */}
      {(checkinView.kind === 'loading' || checkinView.kind === 'error') && <Card title={t('每日签到')}>
        <p role={checkinView.kind === 'loading' ? 'status' : 'alert'}>
          {t(checkinView.kind === 'loading' ? '加载中…' : '无法读取签到状态。')}
        </p>
        {checkinView.kind === 'error' && (
          <Button size="sm" variant="outline" onClick={() => void refreshCheckin()}>{t('重试')}</Button>
        )}
      </Card>}
      {(checkinView.kind === 'ready' || checkinView.kind === 'locked'
        || checkinView.kind === 'unknown' || checkinView.kind === 'checked') && (
        <Card title={t('每日签到')} bodyClassName="">
          <div className="wallet-metrics-row">
            <div>
              <div className="wallet-label">{t('今日状态')}</div>
              <div className="wallet-value-15 wallet-mt4">
                {t(checkinView.kind === 'checked' ? '已签到' : '未签到')}
              </div>
              {checkinView.kind === 'locked' && <p role="status">{t('成功调用 {{completed}}/{{required}} 次', {
                completed: checkinView.completed, required: checkinView.required,
              })}</p>}
              {checkinView.kind === 'unknown' && <p role="status">{t('暂无法确认签到资格')}</p>}
            </div>
            {typeof checkin?.count === 'number' && Number.isSafeInteger(checkin.count) && checkin.count >= 0 && <div>
              <div className="wallet-label">{t('本月签到')}</div>
              <div className="wallet-value-15 wallet-mt4">{checkin.count} {t('天')}</div>
            </div>}
            {typeof checkin?.month_total === 'number' && Number.isSafeInteger(checkin.month_total) && checkin.month_total >= 0 && <div>
              <div className="wallet-label">{t('本月累计奖励')}</div>
              <div className="wallet-value-15 wallet-mt4 wallet-accent">
                {fmtYuan(yuanOf(checkin.month_total))}
                <span className="wallet-unit-sub">
                  <QuotaAmount value={checkin.month_total} unit />
                </span>
              </div>
            </div>}
            <Button size="sm" onClick={() => void handleCheckin()} disabled={checkingIn || checkinView.kind !== 'ready'}>
              {checkinView.kind === 'checked' ? t('今日已签') : checkingIn ? t('签到中...') : t('立即签到')}
            </Button>
            {(checkinView.kind === 'locked' || checkinView.kind === 'unknown') && (
              <Button size="sm" variant="outline" onClick={() => void refreshCheckin()}>{t('重试')}</Button>
            )}
          </div>
        </Card>
      )}

      </>}

      {/* Keep the renewal control mounted across workspace navigations so an
          in-flight change is not aborted merely by inspecting another panel. */}
      {accountId && <div hidden={section !== 'subscriptions'}>
        <Card><WalletAutoRenew key={accountId} canTopUp={!criticalFailed && Boolean(epay && epay.enabled !== false)} topUpHref={sectionLink('topup')} /></Card>
      </div>}

      {section === 'subscriptions' && <>
      {/* 订阅套餐购买（#85 套餐订阅化，对齐 new-api SubscriptionCard） */}
      {(subscriptionRead !== 'ready' || subPlans.length > 0 || mySubs.length > 0 || pendingSubscription || subscriptionPurchaseError || currentSubscriptionStorage?.unavailable) && (
        <Card title={t('订阅套餐')} bodyClassName="">
          {subscriptionRead !== 'ready' && <p role={subscriptionRead === 'loading' ? 'status' : 'alert'}>
            {t(subscriptionRead === 'loading' ? '加载中…' : '部分数据加载失败，请刷新重试')}
          </p>}
          {currentSubscriptionStorage?.unavailable && !subscriptionPurchaseError && (
            <p className="error-message" role="alert">{t('无法保存订阅购买记录，未提交购买。请先恢复浏览器存储或联系管理员。')}</p>
          )}
          {subscriptionPurchaseError && <p className="error-message" role="alert">{subscriptionPurchaseError}</p>}
          {pendingSubscription && (
            <div className="wallet-payment-return">
              <p role="status">
                {t('订阅「{{name}}」的上一次购买尚待核对，请勿重复购买。', {
                  name: subPlans.find((p) => p.id === pendingSubscription.plan_id)?.name ?? pendingSubscription.plan_id,
                })}
              </p>
              <div className="wallet-payment-return-actions">
                <Button variant="outline" size="sm" disabled={subscriptionRead === 'loading' || buyingSubId !== null} onClick={() => handleRetrySubscription(pendingSubscription)}>
                  {buyingSubId !== null ? t('购买中...') : t('继续核对原订阅购买')}
                </Button>
                <span>{t('购买操作编号')}：<code className="key-value">{pendingSubscription.operation_id}</code></span>
              </div>
            </div>
          )}
          <SubscriptionCompare
            plans={comparePlans}
            priceOf={(p) => (p.price === undefined ? '—' : `${Number(p.price).toFixed(2)}`)}
          />
          <div className={`plans-grid${mySubs.length ? ' wallet-plans-grid--spaced' : ''}`}>
            {subPlans.map((p) => {
              const usageRatio = usagePackRatioText(p.usage_pack_ratio);
              return (
              <div key={p.id} className="plan-card wallet-plan-card">
                <div className="plan-card-head wallet-plan-card-head">
                  <strong className="wallet-plan-name">{p.name}</strong>
                  <span className="wallet-plan-price">{fmtYuan(Number(p.price || 0))}</span>
                </div>
                <div className="wallet-plan-body">
                  <div className="wallet-plan-meta wallet-plan-meta-strong">
                    <span className="wallet-plan-meta-label">{t('时长')}</span>
                    <span>{fmtSubDuration(p)}</span>
                  </div>
                  <div className="wallet-plan-meta wallet-plan-meta-strong">
                    <span className="wallet-plan-meta-label">{t('订阅配额')}</span>
                    <span>{p.total_amount ? <><QuotaAmount value={p.total_amount} unit />（≈{fmtYuan(yuanOf(p.total_amount))}）</> : t('不限')}</span>
                  </div>
                  <div className="wallet-plan-meta">
                    <span className="wallet-plan-meta-label">{t('周期重置')}</span>
                    <span>{fmtResetPeriod(p.quota_reset_period)}</span>
                  </div>
                  {usageRatio !== null && (
                    <div className="wallet-plan-meta">
                      <span className="wallet-plan-meta-label">{t('用量倍率')}</span>
                      <span>×{usageRatio}</span>
                    </div>
                  )}
                  {p.upgrade_group && (
                    <div className="wallet-plan-meta">
                      <span className="wallet-plan-meta-label">{t('专属分组')}</span>
                      <span>{p.upgrade_group}</span>
                    </div>
                  )}
                </div>
                <p className="wallet-plan-policy">{t('每次购买单独计时，不会延长已有套餐的到期时间。')}</p>
                {usageRatio !== null && <p className="wallet-plan-policy">{t('本套餐每次购买为独立额度包，自购买生效起 30 天有效。')}</p>}
                <p className="wallet-plan-policy">{t('已有额度包保留至原到期时间，不合并、不清空、不延长。')}</p>
                <p className="wallet-plan-policy">{t('购买不会自动续费。如需续费，请在「自动续费」中主动确认；自动续费仅从钱包扣款，不会自动充值。')}</p>
                {p.block_same_plan_overlap === true && <p className="wallet-plan-policy">{samePlanRenewalRule}</p>}
                <p className="wallet-plan-policy">{t(walletOverflowPolicy(p.allow_wallet_overflow))}</p>
                {p.description && (
                  <p className="wallet-plan-desc">{p.description}</p>
                )}
                <Button
                  size="sm"
                  className="wallet-plan-buy"
                  disabled={subscriptionRead !== 'ready' || buyingSubId !== null || p.allow_balance_pay === false || !currentSubscriptionStorage
                    || currentSubscriptionStorage.unavailable || Boolean(pendingSubscription)}
                  onClick={() => handleBuySubscription(p)}
                >
                  {p.allow_balance_pay === false
                    ? t('不支持余额购买')
                    : buyingSubId === p.id ? t('购买中...') : t('余额购买')}
                </Button>
              </div>
              );
            })}
          </div>

          {otherPacks.length > 0 && <button type="button" aria-expanded={showOtherSubs}
            className="btn btn-sm btn-outline" onClick={() => setShowOtherSubs(!showOtherSubs)}>
            {t('其他订阅记录（{{count}}）', { count: otherPacks.length })}
          </button>}
          {otherPacks.length > 0 && showOtherSubs && (
            <div className="table-wrapper table-wrapper-scroll">
              <table className="dense-table">
                <thead>
                  <tr>
                    <th>{t('套餐')}</th>
                    <th>{t('状态')}</th>
                    <th>{t('已用/总配额')}</th>
                    <th>{t('到期时间')}</th>
                    <th>{t('下次重置')}</th>
                  </tr>
                </thead>
                <tbody>
                  {otherPacks.map((s) => {
                    const badge = subStatusBadge(s);
                    const active = s.status === 'active' && s.start_time <= subscriptionClock && s.end_time > subscriptionClock;
                    return (
                      <tr key={s.id}>
                        <td>{s.plan_name || s.plan_id}</td>
                        <td><span className={badge.cls}>{badge.text}</span></td>
                        <td>
                          {s.amount_total > 0
                            ? <><QuotaAmount value={s.amount_used} /> / <QuotaAmount value={s.amount_total} unit />（≈{fmtYuan(yuanOf(s.amount_used))} / {fmtYuan(yuanOf(s.amount_total))}）</>
                            : <><QuotaAmount value={s.amount_used} unit /> / {t('不限')}</>}
                        </td>
                        <td>{s.end_time > 0 ? formatDateTime(s.end_time, i18n.language) : '—'}</td>
                        <td>{active && s.next_reset_time > 0 ? formatDateTime(s.next_reset_time, i18n.language) : '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {subscriptionRead === 'ready' && subPlans.length === 0 && mySubs.length === 0 &&
        !pendingSubscription && !subscriptionPurchaseError && !currentSubscriptionStorage?.unavailable && (
          <Card title={t('我的订阅')}><EmptyState message={t('暂无订阅套餐')} /></Card>
      )}
      </>}

      {section === 'referrals' && (
      <Card title={t('邀请计划')}>
        <p className="wallet-referral-description">{t('分享邀请链接。若平台发放注册奖励，可在这里领取到钱包。')}</p>
        <dl className="wallet-referral-metrics">
          <div>
            <dt>{t('待领取奖励')}</dt>
            <dd><QuotaAmount value={me?.aff_quota} unit /></dd>
          </div>
          <div>
            <dt>{t('累计注册奖励')}</dt>
            <dd><QuotaAmount value={me?.aff_history_quota} unit /></dd>
          </div>
          <div>
            <dt>{t('已邀请人数')}</dt>
            <dd>{typeof me?.aff_count === 'number' ? formatNumber(me.aff_count, i18n.language) : '—'}</dd>
          </div>
        </dl>
        <div className="wallet-referral-link">
          {inviteLink ? (
            <code className="key-value wallet-referral-url">{inviteLink}</code>
          ) : (
            <p className="wallet-referral-status" role={inviteLoading ? 'status' : undefined}>
              {t(inviteLoading ? '加载中…' : '邀请链接暂不可用')}
            </p>
          )}
          <Button variant="outline" size="sm" onClick={() => { void copyInviteLink(); }} disabled={!inviteLink}>
            {t('复制邀请链接')}
          </Button>
          <Button size="sm" onClick={() => void claimAff()} disabled={claiming || !me?.aff_quota}>
            {claiming ? t('领取中...') : t('领取奖励')}
          </Button>
        </div>
        <WalletCashback />
      </Card>

      )}

      {section === 'topup' && <>
      {!criticalFailed && (!epay || epay.enabled === false ? (
        <Card>
          <EmptyState
            message={t('暂未开通在线充值。你仍可使用兑换码，或联系客服。')}
            icon={<CreditCard size={32} strokeWidth={1.6} aria-hidden="true" />}
          />
        </Card>
      ) : (
        <>
          <Card title={<span id="wallet-topup">{t('充值')}</span>} bodyClassName="wallet-topup">
            {/* 预设档位（new-api 式）：快捷选择 + 实时换算 */}
            <div className="wallet-amount-grid">
              {amountPresets.map((v) => {
                const active = topupAmount === v;
                return (
                  <button
                    key={v}
                    type="button"
                    className={`wallet-amount-preset ${active ? 'active' : ''}`}
                    aria-pressed={active}
                    disabled={submitting}
                    onClick={() => { setAmount(String(v)); setTopupError(''); }}
                  >
                    <span className="wallet-amount-num">{fmtYuan(v)}</span>
                  </button>
                );
              })}
            </div>
            <form onSubmit={(e: FormEvent) => { e.preventDefault(); void handleTopup(); }} className="wallet-topup-form">
              {topupError && <div className="error-message" role="alert">{topupError}</div>}
              <Input
                label={t('充值金额（元）')}
                type="number"
                inputMode="numeric"
                step="1"
                min={epay.min_topup || 1}
                value={amount}
                onChange={(e) => { setAmount(e.target.value); setTopupError(''); }}
                disabled={submitting}
                hint={`${t('最低')} ${minTopup} ${t('元')} · ${t('请输入整数金额')}`}
              />
              {/* 支付方式按钮网格（new-api 式） */}
              <div>
                <div className="wallet-field-label">{t('支付方式')}</div>
                <div className="wallet-method-grid">
                  {methods.map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`wallet-method ${method === m ? 'active' : ''}`}
                      aria-pressed={method === m}
                      onClick={() => { setMethod(m); setTopupError(''); }}
                      disabled={submitting}
                    >
                      <span className="wallet-method-icon">{m === 'alipay' ? t('支付宝') : m === 'wxpay' ? t('微信') : m}</span>
                    </button>
                  ))}
                </div>
              </div>
              {currentQuote ? (
                <div className="wallet-pay-summary" role="status">
                  <span>{t('实付金额')}</span>
                  <span className="wallet-pay-amount">{fmtYuan(currentQuote.pay_money)}</span>
                  <span className="wallet-pay-arrow" aria-hidden="true">→</span>
                  <span>{t('到账额度')}</span>
                  <span className="wallet-pay-quota">{fmtQuotaUnit(currentQuote.quota)}</span>
                </div>
              ) : quoteFailed ? (
                <p role="alert">{t('无法获取充值试算，未创建订单。')}{' '}
                  <Button type="button" variant="outline" size="sm" onClick={() => setQuoteRevision((revision) => revision + 1)}>{t('重试')}</Button>
                </p>
              ) : canQuote ? <p role="status">{t('正在获取充值试算…')}</p> : null}
              {!methods.length ? <p role="status">{t('暂无可用支付方式')}</p> : null}
              {epay.topup_link && (
                <p className="wallet-note">
                  {t('其他充值方式')}：
                  <a href={epay.topup_link} target="_blank" rel="noreferrer" className="wallet-link">
                    {epay.topup_link}
                  </a>
                </p>
              )}
              <Button type="submit" disabled={submitting || !currentQuote}>
                {submitting
                  ? t('正在跳转...')
                  : t('前往支付')}
              </Button>
            </form>
          </Card>
        </>
      ))}

      <Card title={t('兑换码充值')}>
        <form onSubmit={(e: FormEvent) => {
          e.preventDefault();
          const code = redeemCode.trim();
          if (!code) {
            setRedeemError(t('请输入兑换码'));
            return;
          }
          // 兑换码一经提交立即消费（不可逆），先确认再执行
          setConfirmState({
            title: t('确认兑换'),
            message: <>{t('即将兑换以下兑换码，兑换后立即生效且无法撤销：')}<br /><code className="key-value">{code}</code></>,
            confirmText: t('确认兑换'),
            onConfirm: () => handleRedeem(),
          });
        }} className="wallet-form-stack">
          {redeemError && <div className="error-message" role="alert">{redeemError}</div>}
          <Input
            label={t('兑换码')}
            value={redeemCode}
            onChange={(e) => setRedeemCode(e.target.value)}
            placeholder={t('输入兑换码')}
            hint={t('兑换成功后，额度将计入你的钱包。')}
            className="wallet-redeem-input"
          />
          <Button type="submit" disabled={redeeming}>
            {redeeming ? t('兑换中...') : t('立即兑换')}
          </Button>
        </form>
      </Card>

      </>}

      {(section === 'overview' || section === 'bills') && (
        <WalletLedger key={`${me?.quota}:${me?.used_quota}:${me?.remaining}`} preview />
      )}

      <ConfirmDialog state={confirmState} onClose={() => setConfirmState(null)} />

      </>}

      <WalletOrderPreview
        visible={!loading && section === 'bills'}
        orders={orders}
        ordersLoading={ordersLoading}
        ordersFailed={ordersFailed}
        onRetry={() => void loadOrders()}
        fmtYuan={fmtYuan}
        yuanOf={yuanOf}
      />
    </div>
  );
}
