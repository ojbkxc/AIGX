import QuotaAmount from '../components/QuotaAmount';
import { useState, useEffect, type FormEvent, useRef, useCallback, useMemo} from 'react';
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
import {
  applyTableColumns,
  readTableColumns,
  resetTableColumns,
  writeTableColumns,
  type TableColumnDef,
  type TableColumnItem,
  type TableColumnState,
} from '../lib/tableColumns';
import { subscriptionOperationKey, tableColcfgKey } from '../lib/storage-keys';
import TableColumnSettings from '../components/ui/TableColumnSettings';
import { useColumnResize } from '../components/ui/useColumnResize';
import { Tooltip } from '../components/ui';
import { Columns3, CreditCard, Receipt, AlertTriangle } from 'lucide-react';
import { setQuotaPerYuan } from '../lib/quotaRate';
import { copyText } from '../lib/clipboard';
import { formatCurrency, formatDateTime, formatNumber } from '../lib/format';
import { readPaymentReturn, walletPathWithoutReturn, walletOrderStatus } from '../lib/wallet-return';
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
  aff_count?: number;
  aff_quota?: number;
  aff_history_quota?: number;
}

interface CheckinState {
  enabled?: boolean;
  min_quota?: number;
  max_quota?: number;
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
  upgrade_group?: string;
  sort_order?: number;
  [key: string]: unknown;
}

/** 我的订阅实例（#85，对齐后端 /api/subscription/self） */
interface MySubscription {
  id: string;
  plan_id: string;
  amount_total: number;
  amount_used: number;
  start_time: number;
  end_time: number;
  status: string;
  next_reset_time: number;
  upgrade_group?: string;
  plan_name?: string;
  plan_price?: number;
  [key: string]: unknown;
}

interface WalletOrder {
  trade_no: string;
  money?: number;
  amount?: number;
  quota?: number | null;
  payment_method?: string;
  status?: string;
  create_time?: number;
}

function walletAccountId(user: Pick<WalletUser, 'id'> | null | undefined): string | null {
  const id = user?.id;
  return typeof id === 'string' && id.trim() ? id
    : typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : null;
}

const WALLET_SECTION_LABELS: Record<WalletSection, string> = {
  overview: '钱包概览',
  topup: '充值中心',
  subscriptions: '我的订阅',
  bills: '账单中心',
  referrals: '邀请奖励',
};
const LS_TCOLS = tableColcfgKey('wallet-orders');
/** 钱包只预览最近订单，历史在独立的我的订单页 */
const WALLET_ORDER_PREVIEW_LIMIT = 5;
/** 订单表列声明（订单号/操作语义锁定——订单无操作列，单号即主键） */
const WALLET_ORDER_COL_DEFS: TableColumnDef[] = [
  { key: 'trade_no', label: '订单号', width: 240, locked: true },
  { key: 'amount', label: '面值', align: 'right', width: 100 },
  { key: 'money', label: '实付', align: 'right', width: 100 },
  { key: 'quota', label: '到账额度', align: 'right', width: 110 },
  { key: 'pay', label: '支付方式', width: 110 },
  { key: 'status', label: '状态', align: 'center', width: 90 },
  { key: 'created', label: '创建时间', width: 160 },
];
export default function Wallet(): JSX.Element {
  const location = useLocation();
  const navigate = useNavigate();
  const section = walletSectionAt(location.search, location.hash);
  const sectionLink = (next: WalletSection) => walletSectionHref(next, location.search);
  // 订单表列设置（公共层；订阅小表 5 列固定不接）
  const [colState, setColState] = useState<TableColumnState>(() => readTableColumns(LS_TCOLS, WALLET_ORDER_COL_DEFS));
  const [colPanelOpen, setColPanelOpen] = useState(false);
  const colPanelRef = useRef<HTMLDivElement | null>(null);
  const commitOrderCols = useCallback((next: TableColumnItem[], persist: boolean) => {
    setColState((prev) => {
      const nextState: TableColumnState = { ...prev, items: next };
      if (persist) writeTableColumns(LS_TCOLS, nextState);
      return nextState;
    });
  }, []);
  const resetOrderCols = useCallback(() => setColState(resetTableColumns(LS_TCOLS, WALLET_ORDER_COL_DEFS)), []);
  const orderCols = useMemo(() => applyTableColumns(colState, WALLET_ORDER_COL_DEFS), [colState]);
  const orderKeySet = useMemo(() => new Set(orderCols.map((c) => c.key)), [orderCols]);
  const orderResize = useColumnResize({
    widths: Object.fromEntries(colState.items.filter((i) => i.width != null).map((i) => [i.key, i.width as number])),
    setWidths: (next) => {
      commitOrderCols(
        colState.items.map((i) => {
          const w = next[i.key];
          const defW = WALLET_ORDER_COL_DEFS.find((d) => d.key === i.key)?.width;
          if (w == null || (defW != null && w === defW)) {
            const { width: _drop, ...rest } = i;
            return rest;
          }
          return { ...i, width: w };
        }),
        true,
      );
    },
    defaultWidths: Object.fromEntries(WALLET_ORDER_COL_DEFS.map((d) => [d.key, d.width])),
    lockedKeys: new Set(WALLET_ORDER_COL_DEFS.filter((d) => d.locked).map((d) => d.key)),
    onCommit: () => { /* 落盘已在 setWidths 内做 */ },
  });
  const [me, setMe] = useState<WalletUser | null>(null);
  const [epay, setEpay] = useState<EpayConfig | null>(null);
  const [orders, setOrders] = useState<WalletOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // 支付信息是否「加载失败」（区别于「请求成功但未启用」）——失败不能误报「未配置易支付」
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
  const [checkinRead, setCheckinRead] = useState<SectionRead>('loading');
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
    setError('');
    setQuoteRevision((version) => version + 1);
    setInviteLoading(true);
    setAffCode('');
    setCheckinRead('loading');
    setCheckin(null);
    setSubscriptionRead('loading');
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

    void api.checkinStatus().then((result) => {
      if (!isCurrent()) return;
      // Unconfigured check-in is explicitly a successful read of a disabled feature.
      setCheckin(result?.success ? (result.data ?? null) as CheckinState | null : null);
      setCheckinRead('ready');
    }).catch(() => {
      if (!isCurrent()) return;
      setCheckinRead('error');
      reportOptionalFailure();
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
    if (!user || !paymentReadable) {
      const cause = account.status === 'rejected' ? account.reason
        : payment.status === 'rejected' ? payment.reason : null;
      setError((cause instanceof Error && cause.message) || tRef.current('加载失败，请稍后重试'));
    }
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
        if (!epayFailed) setError('');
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
    setError('');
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
        setTopupError(t('支付网关未返回跳转地址，请检查易支付配置'));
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
        setTopupError(err instanceof Error ? err.message : String(err));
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

  const handleBuySubscription = (p: SubPlan) => {
    if (!accountId || !currentSubscriptionStorage || currentSubscriptionStorage.unavailable || pendingSubscription) return;
    const rate = epay?.price;
    const raw = typeof rate === 'number' && rate > 0 && typeof p.price === 'number' && p.price >= 0
      ? rate * p.price : NaN;
    // Same rounding as the current wallet endpoint, but the administrator can
    // change the conversion rate; the server still authorizes the purchase.
    const estimatedDebit = Math.trunc(raw > 0 ? raw + 0.999999 : raw);
    setConfirmState({
      title: t('确认购买订阅'),
      message: (
        <>
          {t('即将以余额购买订阅「{{name}}」，将从余额扣费，订阅期间消耗优先走订阅配额池。', { name: p.name })}
          {p.total_amount ? <><br />{t('订阅总配额')}：{fmtQuotaBoth(p.total_amount)}</> : null}
          <br />{t(walletOverflowPolicy(p.allow_wallet_overflow))}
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

  /** 每日签到：随机奖励直进可用配额（一人一天一次） */
  const handleCheckin = async () => {
    setCheckingIn(true);
    try {
      const res = await api.doCheckin();
      const awarded = res.data?.quota_awarded;
      if (res.success && typeof awarded === 'number' && Number.isSafeInteger(awarded) && awarded > 0) {
        addToast(`${t('签到成功，获得')} ${fmtQuotaBoth(awarded)}`);
      } else {
        addToast(t('未能确认签到结果，请稍后重试。'), 'error');
      }
      // 刷新余额与签到状态
      const [meRes, statusRes] = await Promise.all([
        api.getMe().catch(() => null),
        api.checkinStatus().catch(() => null),
      ]);
      if (meRes) setMe(meRes.data as WalletUser | null);
      if (statusRes && (statusRes as { success?: boolean }).success) {
        setCheckin((statusRes.data ?? null) as CheckinState | null);
      } else {
        setCheckin(null);
      }
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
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
      const transferred = Number((res?.data as { transferred?: number } | null)?.transferred ?? 0);
      if (transferred > 0) {
        addToast(`${t('已领取')} ${fmtQuotaBoth(transferred)}`);
      } else {
        addToast(t('暂无可领取的邀请奖励'));
      }
      const meRes = await api.getMe();
      if (meRes) setMe(meRes.data as WalletUser | null);
    } catch (err) {
      addToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setClaiming(false);
    }
  };

  // 兑换码兑换（放在 loading 早退之前，保证 hooks 与事件处理函数定义顺序稳定）
  const handleRedeem = async () => {    if (!redeemCode.trim()) {
      setRedeemError(t('请输入兑换码'));
      return;
    }
    setRedeeming(true);
    setError('');
    setRedeemError('');
    try {
      const res = await api.redeem(redeemCode.trim());
      const data = res?.data ?? {};
      const msg = (data as { message?: string }).message || (data as { msg?: string }).msg || t('兑换成功');
      addToast(String(msg));
      setRedeemCode('');
      // 刷新账户信息
      const meRes = await api.getMe();
      if (meRes) setMe(meRes.data as WalletUser | null);
    } catch (err) {
      setRedeemError(err instanceof Error ? err.message : String(err));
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

  if (loading) {
    return (
      <div>
        <PageHeader
          title={t('个人钱包')}
          subtitle={t('查看当前账户额度、订单和订阅')}
        />
        {workspaceNav}
        <SkeletonCards count={3} />
        <SkeletonTable columns={6} rows={6} />
      </div>
    );
  }

  // Only the server can identify active reservations in the available balance.
  const remaining = me?.remaining;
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
    return map[period || 'never'] || period || '';
  };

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
    if (s.amount_total > 0 && s.amount_used >= s.amount_total) return { cls: neutral, text: t('额度已用完') };
    return { cls: 'badge badge-success', text: t('生效中') };
  };

  // /api/orders/me already returns orders newest-first by create_time.
  const recentOrders = orders.slice(0, WALLET_ORDER_PREVIEW_LIMIT);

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
      {error && <div className="error-message">{error}</div>}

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
        <Card bodyClassName="wallet-account">
          <div className="wallet-summary-row">
            <div>
              <div className="wallet-label">{t('当前账户')}</div>
              <div className="wallet-value-18">{me.email || '—'}</div>
            </div>
            <div>
              <div className="wallet-label">{t('可用额度')}</div>
              <div className="wallet-value-22 wallet-accent"><QuotaAmount value={remaining} unit showExact /></div>
              {typeof remaining === 'number' && epay && typeof epay.price === 'number' && epay.price > 0 ? (
                <div className="wallet-sub">{t('按当前倍率估算：{{amount}}，非现金余额', { amount: fmtYuan(yuanOf(remaining)) })}</div>
              ) : null}
            </div>
            <div>
              <div className="wallet-label">{t('已用额度')}</div>
              <div className="wallet-value-16"><QuotaAmount value={me.used_quota} unit /></div>
            </div>
          </div>
        </Card>
      ) : null}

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
      {checkinRead !== 'ready' && <Card title={t('每日签到')}>
        <p role={checkinRead === 'loading' ? 'status' : 'alert'}>
          {t(checkinRead === 'loading' ? '加载中…' : '部分数据加载失败，请刷新重试')}
        </p>
      </Card>}
      {checkin?.enabled && (
        <Card title={t('每日签到')} bodyClassName="">
          <div className="wallet-metrics-row">
            <div>
              <div className="wallet-label">{t('今日状态')}</div>
              <div className="wallet-value-15 wallet-mt4">
                {checkin.checked_today ? t('已签到') : t('未签到')}
              </div>
            </div>
            <div>
              <div className="wallet-label">{t('奖励区间')}</div>
              <div className="wallet-value-15 wallet-mt4">
                {checkin.min_quota === checkin.max_quota
                  ? fmtQuotaBoth(checkin.min_quota ?? 0)
                  : `${fmtQuotaBoth(checkin.min_quota ?? 0)} ~ ${fmtQuotaBoth(checkin.max_quota ?? 0)}`}
              </div>
            </div>
            <div>
              <div className="wallet-label">{t('本月签到')}</div>
              <div className="wallet-value-15 wallet-mt4">{checkin.count ?? 0} {t('天')}</div>
            </div>
            <div>
              <div className="wallet-label">{t('本月累计奖励')}</div>
              <div className="wallet-value-15 wallet-mt4 wallet-accent">
                {fmtYuan(yuanOf(checkin.month_total ?? 0))}
                <span className="wallet-unit-sub">
                  <QuotaAmount value={checkin.month_total ?? 0} unit />
                </span>
              </div>
            </div>
            <Button size="sm" onClick={() => void handleCheckin()} disabled={checkingIn || checkin.checked_today}>
              {checkin.checked_today ? t('今日已签') : checkingIn ? t('签到中...') : t('立即签到')}
            </Button>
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
          <div className={`plans-grid${mySubs.length ? ' wallet-plans-grid--spaced' : ''}`}>
            {subPlans.map((p) => (
              <div key={p.id} className="plan-card wallet-plan-card">
                <div className="plan-card-head wallet-plan-card-head">
                  <strong className="wallet-plan-name">{p.name}</strong>
                  <span className="wallet-plan-price">{fmtYuan(Number(p.price || 0))}</span>
                </div>
                <div className="wallet-plan-body">
                  <div className="wallet-plan-meta">
                    <span className="wallet-plan-meta-label">{t('时长')}</span>
                    <span>{fmtSubDuration(p)}</span>
                  </div>
                  <div className="wallet-plan-meta">
                    <span className="wallet-plan-meta-label">{t('订阅配额')}</span>
                    <span>{p.total_amount ? <><QuotaAmount value={p.total_amount} unit />（≈{fmtYuan(yuanOf(p.total_amount))}）</> : t('不限')}</span>
                  </div>
                  <div className="wallet-plan-meta">
                    <span className="wallet-plan-meta-label">{t('周期重置')}</span>
                    <span>{fmtResetPeriod(p.quota_reset_period)}</span>
                  </div>
                  {p.upgrade_group && (
                    <div className="wallet-plan-meta">
                      <span className="wallet-plan-meta-label">{t('专属分组')}</span>
                      <span>{p.upgrade_group}</span>
                    </div>
                  )}
                </div>
                <p className="wallet-plan-policy">{t(walletOverflowPolicy(p.allow_wallet_overflow))}</p>
                {p.description && (
                  <p className="wallet-plan-desc">{p.description}</p>
                )}
                <Button
                  size="sm"
                  className="wallet-plan-buy"
                  disabled={buyingSubId !== null || p.allow_balance_pay === false || !currentSubscriptionStorage
                    || currentSubscriptionStorage.unavailable || Boolean(pendingSubscription)}
                  onClick={() => handleBuySubscription(p)}
                >
                  {p.allow_balance_pay === false
                    ? t('不支持余额购买')
                    : buyingSubId === p.id ? t('购买中...') : t('余额购买')}
                </Button>
              </div>
            ))}
          </div>

          {/* 我的订阅列表 */}
          {mySubs.length > 0 && (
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
                  {mySubs.map((s) => {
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
            message={t('管理员尚未配置易支付，暂无法充值。请联系管理员在「易支付」页面完成配置。')}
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
              {topupError && <div className="error-message">{topupError}</div>}
              <Input
                label={t('充值金额（元）')}
                type="number"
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
          {redeemError && <div className="error-message">{redeemError}</div>}
          <Input
            label={t('兑换码')}
            value={redeemCode}
            onChange={(e) => setRedeemCode(e.target.value)}
            placeholder={t('输入兑换码直接充值配额')}
            hint={t('输入管理员发放的兑换码，即可将对应额度充入账户。')}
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

      {section === 'bills' && <Card
        title={<span id="wallet-orders" tabIndex={-1}>{ordersLoading || ordersFailed ? t('我的订单') : `${t('我的订单')} (${orders.length})`}</span>}
        actions={
          <div className="wallet-payment-return-actions">
            <Link className="btn btn-outline btn-sm" to="/my-orders">{t('查看全部订单')}</Link>
            <div className="as-colset wallet-colset" ref={colPanelRef}>
              <Tooltip label={t('列设置（显隐 / 顺序 / 对齐 / 列宽拖动）')}>
                <button
                  type="button"
                  className={`btn btn-outline btn-sm${colPanelOpen ? ' as-colset-open' : ''}`}
                  onClick={() => setColPanelOpen((v) => !v)}
                  aria-label={t('列设置')}
                >
                  <Columns3 size={14} />
                </button>
              </Tooltip>
              {colPanelOpen && (
                <TableColumnSettings
                  open
                  onClose={() => setColPanelOpen(false)}
                  defs={WALLET_ORDER_COL_DEFS}
                  items={colState.items}
                  onChange={commitOrderCols}
                  onReset={resetOrderCols}
                  anchorRef={colPanelRef}
                />
              )}
            </div>
          </div>
        }
      >
        {ordersLoading ? <p role="status">{t('加载中…')}</p> : ordersFailed ? (
          <EmptyState
            message={t('订单加载失败，请刷新重试。')}
            icon={<AlertTriangle size={32} strokeWidth={1.6} aria-hidden="true" />}
            action={
              <Button variant="outline" size="sm" onClick={() => void loadOrders()}>
                {t('重试')}
              </Button>
            }
          />
        ) : orders.length === 0 ? (
          <EmptyState message={t('暂无订单')} icon={<Receipt size={32} strokeWidth={1.6} aria-hidden="true" />} />
        ) : (
          <div className="table-wrapper table-wrapper-scroll">
            <table className="dense-table">
              <colgroup>
                {orderCols.map((c) => (
                  <col key={c.key} data-col-key={c.key} style={c.width != null ? { width: `${c.width}px` } : undefined} />
                ))}
              </colgroup>
              <thead>
                <tr>
                  {orderCols.map((c, idx) => {
                    const grip = orderResize.gripProps(c.key, {
                      isLast: idx === orderCols.length - 1,
                      locked: c.locked,
                      defaultWidth: c.width,
                    });
                    return (
                      <th key={c.key} style={c.width != null ? { width: `${c.width}px` } : undefined}>
                        {t(WALLET_ORDER_COL_DEFS.find((d) => d.key === c.key)?.label ?? c.key)}
                        {c.key !== 'trade_no' && (
                          <span className="as-col-grip" title={t('拖动调整列宽 · 双击还原')} {...grip} />
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {recentOrders.map((o) => (
                  <tr key={o.trade_no}>
                    {orderKeySet.has('trade_no') && (
                    <td><code className="key-value wallet-order-code">{o.trade_no}</code></td>
                    )}
                    {orderKeySet.has('amount') && (
                    <td>{o.amount != null ? fmtYuan(Number(o.amount)) : '—'}</td>
                    )}
                    {orderKeySet.has('money') && (
                    <td>{o.money != null ? fmtYuan(Number(o.money)) : '—'}</td>
                    )}
                    {orderKeySet.has('quota') && (
                    <td>
                      {o.quota != null && o.quota > 0
                        ? <><QuotaAmount value={o.quota} unit />（≈{fmtYuan(yuanOf(o.quota))}）</>
                        : '—'}
                    </td>
                    )}
                    {orderKeySet.has('pay') && (
                    <td>{o.payment_method}</td>
                    )}
                    {orderKeySet.has('status') && (
                    <td>
                      <span className={
                        o.status === 'paid' ? 'badge badge-success'
                          : o.status === 'pending' ? 'badge badge-warning'
                            : 'badge badge-neutral'
                      }>
                        {t(walletOrderStatus(o.status))}
                      </span>
                    </td>
                    )}
                    {orderKeySet.has('created') && (
                    <td>{formatDateTime(o.create_time, i18n.language)}</td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>}
    </div>
  );
}
