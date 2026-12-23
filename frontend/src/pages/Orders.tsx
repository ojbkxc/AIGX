import QuotaAmount from '../components/QuotaAmount';
/**
 * 订单管理（管理员）：充值订单 + 订阅订单 双 Tab。
 *
 * 数据口径：
 * - 充值订单 `GET /api/orders?page&page_size&keyword`（verify_admin）→
 *   `{ data, items, total, page, page_size }`；keyword 匹配订单号 / 账号 / 备注 / 支付方式。
 * - 订阅订单 `GET /api/admin/subscription-orders?page&page_size&keyword&order_type&status`
 *   → 同形；keyword 匹配 订单号 / 账号 / 计划，create_time 倒序。
 * - 详情：`GET /api/orders/:trade_no` / `GET /api/admin/subscription-orders/:order_no`；
 *   打开弹窗先展示列表行数据，详情接口返回后原地替换（接口失败保留行数据兜底）。
 *
 * 交互：订单号主色加粗可点 → 详情弹窗；筛选栏尺寸对齐模型管理（h30 / 12px），
 * 表格走全局 .dense-table（12.5px 正文 / 10.5px 表头）。
 */
import FilterDisclosure from '../components/ui/FilterDisclosure';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Plus, Search } from 'lucide-react';
import PageHeader from '../components/PageHeader';
import ConfirmDialog, { type ConfirmState } from '../components/ConfirmDialog';
import { useToast } from '../components/Toast';
import { Card, EmptyState, Modal, SkeletonTable, TabPageShell } from '../components/ui';
import { TablePaginationFooter, useServerPaging } from '../components/ui/TableShell';
import { tablePageSizeKey } from '../lib/storage-keys';
import { api } from '../api';
import { asArray } from '../lib/utils';
import { formatCurrency, formatDateTime, formatNumber } from '../lib/format';
import type { OrderItem, SubscriptionOrderItem, UserSubscriptionItem } from '../types';
import ManualOrderDialog from './ManualOrderDialog';
import './Orders.css';

type OrderTab = 'topup' | 'subscription';

function compactOrderNumber(number?: string): string {
  if (!number) return '—';
  return number.length > 10 ? `${number.slice(0, 10)}…` : number;
}

/** 后端 page_size 上限 100：档位表不提供 >100（避免「选了 200 实际只回 100」的错位）。 */
const ORDER_PAGE_SIZES = [10, 20, 50, 100] as const;

const STATUS_META: Record<string, { cls: string; label: string }> = {
  paid: { cls: 'badge badge-success', label: '已支付' },
  pending: { cls: 'badge badge-warning', label: '待支付' },
  cancelled: { cls: 'badge badge-neutral', label: '已取消' },
  expired: { cls: 'badge badge-neutral', label: '已过期' },
};

const ORDER_TYPE_LABEL: Record<string, string> = {
  new: '新购',
  renew: '续订',
  change: '变更',
};

const PAY_METHOD_LABEL: Record<string, string> = {
  wxpay: '微信支付',
  alipay: '支付宝',
  manual: '手工',
};

const isInternalOrderReference = (reference?: string): boolean => /^internal-order:/i.test(reference ?? '');
const DEFAULT_RECONCILIATION_REASON = 'Administrator confirmed receipt';

/** 状态徽标（未知状态原样展示，不臆造文案）。 */
function StatusBadge({ status }: { status?: string }): JSX.Element {
  const { t } = useTranslation();
  const meta = status ? STATUS_META[status] : undefined;
  if (!meta) return <span className="badge badge-neutral">{status || '—'}</span>;
  return <span className={meta.cls}>{t(meta.label)}</span>;
}

/** ¥ 金额（两位小数 + 千分位，走统一 formatCurrency）。 */
function fmtMoney(n?: number | null, lang?: string): string {
  const v = Number(n);
  if (n == null || !Number.isFinite(v)) return '—';
  return formatCurrency(v, lang, 'CNY');
}

/** 额度数（整数 + 千分位）。 */
function fmtQuota(n?: number | null, lang?: string): string {
  const v = Number(n);
  if (n == null || !Number.isFinite(v)) return '—';
  return formatNumber(Math.round(v), lang);
}

const WALLET_CHECK_LABELS: Record<NonNullable<OrderItem['wallet_check']>['status'], string> = {
  matched: '订单与钱包入账一致',
  credited_pending: '额度已入账，订单尚未更新。请勿再次收款。',
  mismatch: '订单与钱包记录不一致，请核查。',
  not_recorded: '没有找到这笔订单的入账凭证，不代表未到账。',
  unavailable: '无法读取入账凭证。',
};

function OrderWalletCheck({ check }: { check: OrderItem['wallet_check'] }): JSX.Element {
  const { t, i18n } = useTranslation();
  const label = check && Object.prototype.hasOwnProperty.call(WALLET_CHECK_LABELS, check.status)
    ? WALLET_CHECK_LABELS[check.status] : '尚未核对';
  const value = check?.receipt_quota;
  return <>
    <span>{t(label)}</span>
    {typeof value === 'string' && /^-?\d+$/.test(value) && value.length <= 20 && (
      <span className="form-hint">{' · '}{t('钱包凭证额度')}：{new Intl.NumberFormat(i18n.language).format(BigInt(value))}</span>
    )}
  </>;
}

/** unix 秒 → 本地时间；空值显示 —。 */
function fmtTime(ts?: number | null, lang?: string): string {
  return formatDateTime(ts, lang, { hour12: false });
}

/** 支付方式展示文案（未知值原样展示）。 */
function payMethodLabel(method?: string): string {
  if (!method) return '—';
  return PAY_METHOD_LABEL[method] ?? method;
}

type AccountDisplay = { user_email?: string | null; user_username?: string | null };

function displayOrderAccount(order: AccountDisplay | undefined | null): string {
  const name = order?.user_username;
  const email = order?.user_email;
  return [name, email && email !== name ? email : null].filter(Boolean).join(' · ');
}

function OrderAccount({ order }: { order: AccountDisplay | null }): JSX.Element {
  const { t } = useTranslation();
  const account = displayOrderAccount(order);
  return <span className="ord-account" title={account || undefined}>{account || t('账户资料不可用')}</span>;
}

function useOrderSearch() {
  const [mobile, setMobile] = useState(() => !!window.matchMedia?.('(max-width: 767px)').matches);
  useEffect(() => {
    const mq = window.matchMedia?.('(max-width: 767px)');
    if (!mq) return undefined;
    const onChange = (e: MediaQueryListEvent) => setMobile(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const [query, setQuery] = useState('');
  const [account, setAccount] = useState('');
  const [applied, setApplied] = useState({ keyword: '', accountFilter: '' });
  useEffect(() => {
    const timer = window.setTimeout(() => setApplied({ keyword: query.trim(), accountFilter: account.trim() }), 300);
    return () => window.clearTimeout(timer);
  }, [query, account]);
  return { mobile, query, setQuery, account, setAccount, ...applied };
}

function OrderAccountFilter({ value, onChange }: { value: string; onChange: (value: string) => void }): JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="ord-search">
      <Search size={13} className="ord-search-icon" aria-hidden="true" />
      <input type="search" className="form-input" value={value} onChange={(e) => onChange(e.target.value)}
        aria-label={t('按邮箱或用户名筛选')} placeholder={t('按邮箱或用户名筛选')} />
    </div>
  );
}

/* ────────────────────────── 充值订单 Tab ────────────────────────── */

function TopUpOrdersPanel(): JSX.Element {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const addToast = useToast();
  const [rows, setRows] = useState<OrderItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const { mobile, query, setQuery, account, setAccount, keyword, accountFilter } = useOrderSearch();
  // 充值单状态筛选（后端 GET /api/orders 可选 status：pending|paid|expired，缺省全部）
  const [statusFilter, setStatusFilter] = useState('');
  const [detail, setDetail] = useState<OrderItem | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  /** 危险操作二次确认（补单 / 删除），成功后关闭并刷新列表 */
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [settlement, setSettlement] = useState<OrderItem | null>(null);
  const [reference, setReference] = useState('');
  const [reason, setReason] = useState('');
  const [paidAmount, setPaidAmount] = useState('');
  const [settling, setSettling] = useState(false);
  const settlingRef = useRef(false);
  const [manualOrderOpen, setManualOrderOpen] = useState(false);
  const [settlementError, setSettlementError] = useState('');
  const expectedAmount = /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(paidAmount.trim());
  const paidCents = expectedAmount ? Math.round(Number(paidAmount) * 100) : 0;
  const referenceValid = !reference.trim() || /^[a-z0-9_./:-]{3,128}$/i.test(reference.trim());
  const amountMatches = Number.isSafeInteger(paidCents) && paidCents > 0
    && paidCents === Math.round((settlement?.money ?? 0) * 100);
  const canSettle = referenceValid && amountMatches;
  const detailSeqRef = useRef(0);

  // 服务端分页：keyword / 状态变化自动回第 1 页（后端按过滤后集合计算 total）
  const { page, setPage, pageSize, size, setSize, total, setTotal, totalPages } = useServerPaging({
    key: tablePageSizeKey('orders-admin-topup'),
    sizes: ORDER_PAGE_SIZES,
    fallback: 20,
    resetDeps: [keyword, accountFilter, statusFilter],
  });

  // FE-11：加载代次 —— 快速翻页/切筛选时旧响应晚到不覆盖新数据
  const loadSeqRef = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await api.listOrders({
        page,
        page_size: size,
        keyword,
        ...(accountFilter ? { account: accountFilter } : {}),
        status: statusFilter,
      });
      if (seq !== loadSeqRef.current) return;
      // 后端 PageInfo 契约：items 与 data 同值（items 优先，data 兼容旧形状）
      const list = (res as { items?: OrderItem[] }).items ?? (Array.isArray(res.data) ? res.data : []);
      setRows(list);
      setTotal(typeof res.total === 'number' ? res.total : list.length);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [page, size, keyword, accountFilter, statusFilter, setTotal]);

  useEffect(() => {
    void load();
  }, [load]);

  const openDetail = useCallback(async (row: OrderItem) => {
    const no = row.trade_no ?? '';
    const seq = ++detailSeqRef.current;
    setDetail(row);
    setDetailOpen(true);
    if (!no) return;
    try {
      const res = await api.getOrderDetail(no);
      // 每次打开生成新序号，连点或重新打开同一订单都只认最后一次。
      if (detailSeqRef.current === seq && res?.success === true && res.data) setDetail(res.data);
    } catch {
      // 详情接口失败：保留列表行数据兜底（列表已含完整字段）
    }
  }, []);

  const startSettlement = (row: OrderItem): void => {
    const evidence = row.manual_evidence;
    // The server already owns synthetic references; clients must not resend one.
    setReference(isInternalOrderReference(evidence?.reference) ? '' : evidence?.reference ?? '');
    setReason(evidence?.reason === DEFAULT_RECONCILIATION_REASON ? '' : evidence?.reason ?? '');
    setPaidAmount(row.manual_evidence ? (row.manual_evidence.paid_cents / 100).toFixed(2) : '');
    setSettlementError('');
    setSettlement(row);
  };

  const completeRow = async (): Promise<void> => {
    if (!settlement?.trade_no || !canSettle || settlingRef.current) return;
    settlingRef.current = true;
    setSettling(true);
    setSettlementError('');
    try {
      const response = await api.completeOrder(settlement.trade_no, {
        paid_cents: paidCents,
        ...(reference.trim() ? { reference: reference.trim() } : {}),
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      if (response?.success !== true || response.data?.trade_no !== settlement.trade_no || response.data.status !== 'paid') {
        throw new Error(t('未能确认入账结果，请重试同一笔订单。'));
      }
      setSettlement(null);
      addToast(response.already_paid
        ? t('订单已入账，未重复入账') : t('补单成功'), 'success');
      await load();
    } catch (err) {
      setSettlementError(err instanceof Error ? err.message : String(err));
    } finally {
      settlingRef.current = false;
      setSettling(false);
    }
  };

  const archiveRow = async (row: OrderItem): Promise<void> => {
    if (!row.trade_no) return;
    await api.archiveOrder(row.trade_no);
    addToast(t('订单已归档'), 'success');
    await load();
  };

  const statusSelect = (
    <select
      className="form-input ord-mini-select"
      value={statusFilter}
      onChange={(e) => setStatusFilter(e.target.value)}
      aria-label={t('充值订单状态筛选')}
    >
      <option value="">{t('全部状态')}</option>
      <option value="pending">{t('待支付')}</option>
      <option value="paid">{t('已支付')}</option>
      <option value="archived">{t('已归档')}</option>
      <option value="expired">{t('已过期')}</option>
    </select>
  );

  return (
    <>
      <Card
        title={
          <>
            {t('充值订单')}
            <span className="ord-count">({total})</span>
          </>
        }
        actions={
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setManualOrderOpen(true)}>
            <Plus size={15} aria-hidden="true" /> {t('创建订单')}
          </button>
        }
        bodyClassName="ord-body"
      >
        <FilterDisclosure
          defaultOpen={!mobile}
          onResetAdvanced={() => {
            if (mobile) { setAccount(''); return; }
            setStatusFilter('');
          }}
          panelClassName="ord-filters" activeCount={[(mobile ? '' : statusFilter), mobile && account.trim()].filter(Boolean).length}
          primary={<>
              <div className="ord-search">
                <Search size={13} className="ord-search-icon" />
                <input
                  className="form-input"
                  placeholder={t('搜索订单号、备注或支付方式…')}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label={t('搜索充值订单')}
                />
              </div>
              {!mobile && <OrderAccountFilter value={account} onChange={setAccount} />}
              {mobile && statusSelect}
          </>}
        >
          {mobile && <OrderAccountFilter value={account} onChange={setAccount} />}
          {!mobile && statusSelect}
        </FilterDisclosure>
        {error && rows.length > 0 && <div className="error-message" style={{ margin: '10px 14px 0' }}>{error}</div>}
        {loading && rows.length === 0 ? (
          <div className="ord-skel">
            <SkeletonTable columns={9} rows={6} />
          </div>
        ) : error && rows.length === 0 ? (
          /* FE-16：加载失败不与「暂无订单」同屏，给显式重试 */
          <div className="ord-empty">
            <div className="error-message" style={{ marginBottom: 10 }}>{error}</div>
            <button type="button" className="btn btn-outline btn-sm" onClick={() => void load()}>{t('重试')}</button>
          </div>
        ) : rows.length === 0 ? (
          <div className="ord-empty">
            <EmptyState message={query || account || statusFilter ? t('没有匹配的充值订单') : t('暂无充值订单')} />
          </div>
        ) : (
          <div className="table-wrapper table-wrapper-scroll">
            <table className="dense-table ord-table">
              <thead>
                <tr>
                  <th>{t('订单号')}</th>
                  <th>{t('用户')}</th>
                  <th className="ta-right">{t('面值')}</th>
                  <th className="ta-right">{t('订单应付')}</th>
                  <th className="ta-right">{t('预计入账额度')}</th>
                  <th>{t('支付方式')}</th>
                  <th className="ta-center">{t('状态')}</th>
                  <th>{t('创建时间')}</th>
                  <th className="ta-center">{t('操作')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((o, i) => (
                  <tr key={o.trade_no ?? o.id ?? i}>
                    <td className="ord-cell-no" data-col={t('订单号')}>
                      <button
                        type="button"
                        className="ord-no"
                        title={o.trade_no}
                        aria-label={o.trade_no || undefined}
                        onClick={() => void openDetail(o)}
                      >
                        {compactOrderNumber(o.trade_no)}
                      </button>
                    </td>
                    <td className="ord-cell-user" data-col={t('用户')}><OrderAccount order={o} /></td>
                    <td className="ord-cell-amount ta-right" data-col={t('面值')}>{fmtMoney(o.amount, lang)}</td>
                    <td className="ord-cell-amount ta-right" data-col={t('订单应付')}>{fmtMoney(o.money, lang)}</td>
                    <td className="ord-cell-amount ta-right" data-col={t('预计入账额度')}><QuotaAmount value={o.quota} /></td>
                    <td className="ord-cell-pay" data-col={t('支付方式')}>{t(payMethodLabel(o.payment_method))}</td>
                    <td className="ord-cell-status ta-center" data-col={t('状态')}>
                      <StatusBadge status={o.status} />
                      {o.archived_at != null ? <span className="badge badge-neutral">{t('已归档')}</span> : null}
                    </td>
                    <td className="ord-cell-time" data-col={t('创建时间')}>{fmtTime(o.create_time, lang)}</td>
                    <td className="ord-cell-actions ta-center" data-col={t('操作')}>
                      <div className="ord-actions">
                        {/* 手动补单：仅 pending 单可补（后端同样以 pending 为前置，非 pending 报错） */}
                        {o.status === 'pending' && o.archived_at == null && o.trade_no && (
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            title={t('手动补单')}
                            onClick={() => startSettlement(o)}
                          >
                            {t('补单')}
                          </button>
                        )}
                        {o.trade_no && o.archived_at == null && (
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            onClick={() =>
                              setConfirm({
                                title: t('归档订单'),
                                message: t('归档订单 {{no}}？记录仍可查询，不影响支付回调或余额。', { no: o.trade_no }),
                                confirmText: t('归档'),
                                onConfirm: () => archiveRow(o),
                              })
                            }
                          >
                            {t('归档')}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="ord-foot">
          <TablePaginationFooter
            total={total}
            page={page}
            totalPages={totalPages}
            size={pageSize}
            sizes={ORDER_PAGE_SIZES}
            onSizeChange={setSize}
            onPageChange={setPage}
          />
        </div>
      </Card>

      <Modal
        open={detailOpen}
        onClose={() => { detailSeqRef.current += 1; setDetailOpen(false); }}
        title={t('充值订单详情')}
        size="md"
      >
        {detail && (
          <dl className="ord-detail-grid">
            <dt>{t('订单号')}</dt>
            <dd className="ord-mono">{detail.trade_no || '—'}</dd>
            <dt>{t('用户')}</dt>
            <dd><OrderAccount order={detail} /></dd>
            <dt>{t('面值')}</dt>
            <dd>{fmtMoney(detail.amount, lang)}</dd>
            <dt>{t('订单应付')}</dt>
            <dd>{fmtMoney(detail.money, lang)}</dd>
            <dt>{t('预计入账额度')}</dt>
            <dd>{fmtQuota(detail.quota, lang)}</dd>
            <dt>{t('记录实付')}</dt>
            <dd>{detail.recorded_paid_amount != null ? fmtMoney(detail.recorded_paid_amount, lang) : detail.status === 'paid' ? t('未记录') : t('未确认')}</dd>
            <dt>{t('实际入账额度')}</dt>
            <dd>
              {detail.credited_quota == null ? t('未记录') : fmtQuota(detail.credited_quota, lang)}
              {detail.credited_quota != null && detail.user_id && (
                <>{' · '}<Link to={`/wallet-ledger/${encodeURIComponent(detail.user_id)}`}>{t('查看额度流水')}</Link></>
              )}
            </dd>
            <dt>{t('钱包入账核对')}</dt>
            <dd><OrderWalletCheck check={detail.wallet_check} /></dd>
            {detail.remark && <><dt>{t('订单备注')}</dt><dd className="ord-remark">{detail.remark}</dd></>}
            {detail.manual_evidence ? <>
              {isInternalOrderReference(detail.manual_evidence.reference) ? (
                <><dt>{t('收款确认方式')}</dt><dd>{t('管理员人工确认')}</dd></>
              ) : (
                <><dt>{t('支付交易参考号')}</dt><dd>{detail.manual_evidence.reference}</dd></>
              )}
              {detail.manual_evidence.reason !== DEFAULT_RECONCILIATION_REASON && <>
                <dt>{t('人工核对原因')}</dt><dd>{detail.manual_evidence.reason}</dd>
              </>}
            </> : null}
            <dt>{t('支付方式')}</dt>
            <dd>{t(payMethodLabel(detail.payment_method))}</dd>
            <dt>{t('状态')}</dt>
            <dd>
              <StatusBadge status={detail.status} />
              {detail.archived_at != null ? <span className="badge badge-neutral">{t('已归档')}</span> : null}
            </dd>
            <dt>{t('创建时间')}</dt>
            <dd>{fmtTime(detail.create_time, lang)}</dd>
            <dt>{t('入账时间')}</dt>
            <dd>{fmtTime(detail.paid_time, lang)}</dd>
          </dl>
        )}
      </Modal>

      <ManualOrderDialog open={manualOrderOpen} onClose={() => setManualOrderOpen(false)} onCreated={(order) => {
        setManualOrderOpen(false);
        addToast(order.status === 'pending' ? t('待支付订单已创建') : t('已找到该订单'), 'success');
        void load();
        void openDetail(order);
      }} />

      <Modal open={!!settlement} title={t('手动补单')} onClose={() => setSettlement(null)} disabledClose={settling} size="md">
        <form className="ord-dialog-form" onSubmit={(event) => { event.preventDefault(); void completeRow(); }}>
          <p>{t('确认即表示你已核实收到这笔款项。补单会给用户入账，不会发起扣款。')}</p>
          <dl className="ord-detail-grid">
            <dt>{t('订单号')}</dt><dd className="ord-mono">{settlement?.trade_no}</dd>
            <dt>{t('用户')}</dt><dd><OrderAccount order={settlement} /></dd>
            <dt>{t('订单应付')}</dt><dd>{fmtMoney(settlement?.money, lang)}</dd>
            <dt>{t('预计入账额度')}</dt><dd>{fmtQuota(settlement?.quota, lang)}</dd>
          </dl>
          <label htmlFor="manual-settle-amount">{t('已核对实付金额（元）')}</label>
          <input id="manual-settle-amount" className="form-input" required inputMode="decimal" value={paidAmount}
            maxLength={18} disabled={settling} aria-describedby="manual-settle-amount-hint" onChange={(event) => setPaidAmount(event.target.value)} />
          <span className="form-hint" id="manual-settle-amount-hint">
            {paidAmount.trim() && !amountMatches ? t('实付金额必须与订单应付完全一致。') : t('请输入实际到账人民币金额。')}
          </span>
          <details className="ord-dialog-evidence" open={reference || reason ? true : undefined}>
            <summary>{t('添加凭证或备注（可选）')}</summary>
            <div className="ord-dialog-form">
              <label htmlFor="manual-settle-reference">{t('支付交易参考号')}</label>
              <input id="manual-settle-reference" className="form-input" value={reference} maxLength={128}
                disabled={settling} aria-invalid={!referenceValid} onChange={(event) => setReference(event.target.value)} />
              {!referenceValid && <span className="form-hint">{t('参考号需为 3–128 个字母、数字或 _ . / : - 字符。')}</span>}
              <label htmlFor="manual-settle-reason">{t('人工核对原因')}</label>
              <input id="manual-settle-reason" className="form-input" value={reason} maxLength={300}
                disabled={settling} onChange={(event) => setReason(event.target.value)} />
            </div>
          </details>
          {settlementError && <p role="alert" className="error-message">{settlementError}</p>}
          <div className="ord-dialog-actions">
            <button type="button" className="btn btn-outline" disabled={settling} onClick={() => setSettlement(null)}>{t('取消')}</button>
            <button type="submit" className="btn btn-primary" disabled={!canSettle || settling}>{settling ? t('处理中…') : t('确认补单并入账')}</button>
          </div>
        </form>
      </Modal>
      {/* 归档二次确认：失败时 ConfirmDialog 保持打开并显示后端错误文本 */}
      <ConfirmDialog state={confirm} onClose={() => setConfirm(null)} />
    </>
  );
}

/* ────────────────────────── 订阅订单 Tab ────────────────────────── */

const TYPE_FILTERS: Array<[string, string]> = [
  ['', '全部'],
  ['new', '新购'],
  ['renew', '续订'],
  ['change', '变更'],
];

const STATUS_FILTERS: Array<[string, string]> = [
  ['', '全部'],
  ['pending', '待支付'],
  ['paid', '已支付'],
  ['cancelled', '已取消'],
  ['expired', '已过期'],
];

function SubscriptionOrdersPanel(): JSX.Element {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const addToast = useToast();
  const [rows, setRows] = useState<SubscriptionOrderItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const { mobile, query, setQuery, account, setAccount, keyword, accountFilter } = useOrderSearch();
  const [typeFilter, setTypeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [detail, setDetail] = useState<SubscriptionOrderItem | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  /** 取消订阅二次确认 */
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const detailSeqRef = useRef(0);
  /** FE-11：订阅订单列表请求代次 */
  const loadSeqRef = useRef(0);

  const { page, setPage, pageSize, size, setSize, total, setTotal, totalPages } = useServerPaging({
    key: tablePageSizeKey('orders-admin-subscription'),
    sizes: ORDER_PAGE_SIZES,
    fallback: 20,
    resetDeps: [keyword, accountFilter, typeFilter, statusFilter],
  });

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await api.adminListSubscriptionOrders({
        page,
        page_size: size,
        keyword,
        ...(accountFilter ? { account: accountFilter } : {}),
        order_type: typeFilter,
        status: statusFilter,
      });
      if (seq !== loadSeqRef.current) return;
      const list = res.items ?? (Array.isArray(res.data) ? res.data : []);
      setRows(list);
      setTotal(typeof res.total === 'number' ? res.total : list.length);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [page, size, keyword, accountFilter, typeFilter, statusFilter, setTotal]);

  useEffect(() => {
    void load();
  }, [load]);

  const openDetail = useCallback(async (row: SubscriptionOrderItem) => {
    const no = row.order_no ?? '';
    const seq = ++detailSeqRef.current;
    setDetail(row);
    setDetailOpen(true);
    if (!no) return;
    try {
      const res = await api.adminGetSubscriptionOrder(no);
      if (detailSeqRef.current === seq && res?.data) setDetail(res.data);
    } catch {
      // 详情接口失败：保留列表行数据兜底
    }
  }, []);

  /**
   * 取消该订单对应的用户订阅。
   *
   * 订阅订单账本只存 user_id / plan_id，而取消接口要的是**订阅 id**：
   * 先查该用户的订阅，取「同套餐且 active、创建时间最接近本订单」的一条
   * （续订会新建订阅，同套餐可能不止一条），再调取消接口（后端回退分组）。
   * 找不到可取消的订阅时抛错，由确认框显示后端/本地错误文本。
   */
  const cancelRow = async (row: SubscriptionOrderItem): Promise<void> => {
    const res = await api.adminListUserSubscriptions(row.user_id);
    const subs = asArray<UserSubscriptionItem>(res.data, '用户订阅');
    const target = subs
      .filter((s) => s.status === 'active' && s.plan_id === row.plan_id)
      .sort(
        (a, b) =>
          Math.abs(Number(a.created_at ?? 0) - row.create_time) -
          Math.abs(Number(b.created_at ?? 0) - row.create_time),
      )[0];
    if (!target) throw new Error(t('未找到该用户在该套餐上的生效订阅'));
    await api.adminCancelSubscription(target.id);
    addToast(t('已取消订阅'), 'success');
    await load();
  };

  const typeSeg = (
    <div className="ord-seg" role="tablist" aria-label={t('订单类型筛选')}>
      {TYPE_FILTERS.map(([value, label]) => (
        <button
          key={value || 'all'}
          type="button"
          className={`ord-seg-btn${typeFilter === value ? ' active' : ''}`}
          onClick={() => setTypeFilter(value)}
        >
          {t(label)}
        </button>
      ))}
    </div>
  );
  const statusSeg = (
    <div className="ord-seg" role="tablist" aria-label={t('订单状态筛选')}>
      {STATUS_FILTERS.map(([value, label]) => (
        <button
          key={value || 'all'}
          type="button"
          className={`ord-seg-btn${statusFilter === value ? ' active' : ''}`}
          onClick={() => setStatusFilter(value)}
        >
          {t(label)}
        </button>
      ))}
    </div>
  );

  return (
    <>
      <Card
        title={
          <>
            {t('订阅订单')}
            <span className="ord-count">({total})</span>
          </>
        }
        bodyClassName="ord-body"
      >
        <FilterDisclosure
          defaultOpen={!mobile}
          onResetAdvanced={() => {
            if (mobile) { setAccount(''); setTypeFilter(''); return; }
            setStatusFilter('');
            setTypeFilter('');
          }}
          panelClassName="ord-filters" activeCount={[(mobile ? '' : statusFilter), typeFilter, mobile && account.trim()].filter(Boolean).length}
          primary={<>
              <div className="ord-search">
                <Search size={13} className="ord-search-icon" />
                <input
                  className="form-input"
                  placeholder={t('搜索订单号 / 用户 / 计划…')}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label={t('搜索订阅订单')}
                />
              </div>
              {!mobile && <OrderAccountFilter value={account} onChange={setAccount} />}
              {mobile && statusSeg}
          </>}
        >
          {mobile && <OrderAccountFilter value={account} onChange={setAccount} />}
          {typeSeg}
          {!mobile && statusSeg}
        </FilterDisclosure>
        {error && rows.length > 0 && <div className="error-message" style={{ margin: '10px 14px 0' }}>{error}</div>}
        {loading && rows.length === 0 ? (
          <div className="ord-skel">
            <SkeletonTable columns={9} rows={6} />
          </div>
        ) : error && rows.length === 0 ? (
          /* FE-16：加载失败不与「暂无订单」同屏，给显式重试 */
          <div className="ord-empty">
            <div className="error-message" style={{ marginBottom: 10 }}>{error}</div>
            <button type="button" className="btn btn-outline btn-sm" onClick={() => void load()}>{t('重试')}</button>
          </div>
        ) : rows.length === 0 ? (
          <div className="ord-empty">
            <EmptyState message={query || account || statusFilter || typeFilter ? t('没有匹配的订阅订单') : t('暂无订阅订单')} />
          </div>
        ) : (
          <div className="table-wrapper table-wrapper-scroll">
            <table className="dense-table ord-table">
              <thead>
                <tr>
                  <th>{t('订单号')}</th>
                  <th>{t('用户')}</th>
                  <th>{t('类型')}</th>
                  <th>{t('订阅计划')}</th>
                  <th>{t('周期')}</th>
                  <th className="ta-right">{t('支付金额')}</th>
                  <th className="ta-center">{t('状态')}</th>
                  <th>{t('创建时间')}</th>
                  <th className="ta-center">{t('操作')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((o, i) => (
                  <tr key={o.order_no ?? i}>
                    <td className="ord-cell-no" data-col={t('订单号')}>
                      <button
                        type="button"
                        className="ord-no"
                        title={o.order_no}
                        aria-label={o.order_no || undefined}
                        onClick={() => void openDetail(o)}
                      >
                        {compactOrderNumber(o.order_no)}
                      </button>
                    </td>
                    <td className="ord-cell-user" data-col={t('用户')}><OrderAccount order={o} /></td>
                    <td className="ord-cell-pay" data-col={t('类型')}>{t(ORDER_TYPE_LABEL[o.order_type] ?? o.order_type ?? '—')}</td>
                    <td className="ord-cell-plan" data-col={t('订阅计划')} title={o.plan_id}>
                      {o.plan_name || <span className="ord-mono ord-muted">{o.plan_id || '—'}</span>}
                    </td>
                    <td data-col={t('周期')}>{o.period || '—'}</td>
                    <td className="ord-cell-amount ta-right" data-col={t('支付金额')}>{fmtMoney(o.amount, lang)}</td>
                    <td className="ord-cell-status ta-center" data-col={t('状态')}>
                      <StatusBadge status={o.status} />
                    </td>
                    <td className="ord-cell-time" data-col={t('创建时间')}>{fmtTime(o.create_time, lang)}</td>
                    <td className="ord-cell-actions ta-center" data-col={t('操作')}>
                      {/* 已支付订单才对应生效订阅；取消会立即失效并回退用户分组 */}
                      {o.status === 'paid' && o.user_id ? (
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={() =>
                            setConfirm({
                              title: t('取消订阅'),
                              message: t('确认取消用户 {{user}} 的「{{plan}}」订阅吗？取消后立即失效并回退用户分组。', {
                                user: displayOrderAccount(o) || t('账户资料不可用'),
                                plan: o.plan_name || o.plan_id,
                              }),
                              confirmText: t('取消订阅'),
                              danger: true,
                              onConfirm: () => cancelRow(o),
                            })
                          }
                        >
                          {t('取消订阅')}
                        </button>
                      ) : (
                        <span className="ord-muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="ord-foot">
          <TablePaginationFooter
            total={total}
            page={page}
            totalPages={totalPages}
            size={pageSize}
            sizes={ORDER_PAGE_SIZES}
            onSizeChange={setSize}
            onPageChange={setPage}
          />
        </div>
      </Card>

      <Modal
        open={detailOpen}
        onClose={() => { detailSeqRef.current += 1; setDetailOpen(false); }}
        title={t('订阅订单详情')}
        size="md"
      >
        {detail && (
          <dl className="ord-detail-grid">
            <dt>{t('订单号')}</dt>
            <dd className="ord-mono">{detail.order_no || '—'}</dd>
            <dt>{t('用户')}</dt>
            <dd><OrderAccount order={detail} /></dd>
            <dt>{t('订单类型')}</dt>
            <dd>{t(ORDER_TYPE_LABEL[detail.order_type] ?? detail.order_type ?? '—')}</dd>
            <dt>{t('订阅计划')}</dt>
            <dd>{detail.plan_name || '—'}</dd>
            <dt>{t('计划 ID')}</dt>
            <dd className="ord-mono">{detail.plan_id || '—'}</dd>
            <dt>{t('周期')}</dt>
            <dd>{detail.period || '—'}</dd>
            <dt>{t('支付金额')}</dt>
            <dd>{fmtMoney(detail.amount, lang)}</dd>
            <dt>{t('状态')}</dt>
            <dd>
              <StatusBadge status={detail.status} />
            </dd>
            <dt>{t('创建时间')}</dt>
            <dd>{fmtTime(detail.create_time, lang)}</dd>
            <dt>{t('支付时间')}</dt>
            <dd>{fmtTime(detail.paid_time, lang)}</dd>
          </dl>
        )}
      </Modal>

      {/* 取消订阅二次确认：失败时 ConfirmDialog 保持打开并显示错误文本 */}
      <ConfirmDialog state={confirm} onClose={() => setConfirm(null)} />
    </>
  );
}

/* ────────────────────────── 页面 ────────────────────────── */

export default function Orders(): JSX.Element {
  const { t } = useTranslation();

  return (
    <div>
      <PageHeader
        title={t('订单管理')}
        subtitle={t(
          '查询充值订单与订阅订单：支持搜索、筛选与分页，点击订单号查看完整字段。'
        )}
      />

      <TabPageShell<OrderTab>
        ariaLabel={t('订单管理')}
        defaultKey="topup"
        items={[
          { key: 'topup', label: t('充值订单') },
          { key: 'subscription', label: t('订阅订单') },
        ]}
        panels={{
          topup: <TopUpOrdersPanel />,
          subscription: <SubscriptionOrdersPanel />,
        }}
      />
    </div>
  );
}
