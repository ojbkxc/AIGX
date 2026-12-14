import QuotaAmount from '../components/QuotaAmount';
/**
 * 我的订单（登录用户）：充值订单 + 订阅订单 双 Tab。
 *
 * 数据口径：
 * - 充值订单 `GET /api/orders/me` → `{ data: [TopUpOrder] }`（全量，时间倒序）。
 * - 订阅订单 `GET /api/subscription-orders/me` → `{ data: [SubscriptionOrder] }`（全量倒序）。
 * - 顶部套餐概览：`GET /api/subscription/self`（有活跃订阅才显示，失败静默）。
 *
 * 订单号主色加粗可点（与「查看」按钮同效）→ 详情弹窗；用户端没有订单详情接口，
 * 弹窗直接用列表行数据（后端列表已返回完整字段）。
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, Navigate } from 'react-router-dom';
import PageHeader from '../components/PageHeader';
import { Button, Card, EmptyState, Modal, SkeletonTable, TabPageShell } from '../components/ui';
import { CLIENT_PAGE_SIZES, TablePaginationFooter, usePageSize } from '../components/ui/TableShell';
import { api } from '../api';
import { asArray, isAdmin } from '../lib/utils';
import type { OrderItem, SubscriptionOrderItem, UserSubscriptionItem } from '../types';
import { tablePageSizeKey } from '../lib/storage-keys';
import { formatCurrency, formatNumber } from '../lib/format';
import { supportOrderNumber } from '../lib/order-support';
import './Orders.css';

type MyOrderTab = 'topup' | 'subscription';

function OrderSupportLink({ orderNo }: { orderNo?: string }) {
  const { t } = useTranslation();
  const number = supportOrderNumber(orderNo);
  if (!number) return null;

  return (
    <Link className="btn btn-outline btn-sm" to="/tickets" state={{ orderSupport: number }}>
      {t('订单求助')}
    </Link>
  );
}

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
};

/** 状态徽标（未知状态不透出内部状态码）。 */
function StatusBadge({ status }: { status?: string }): JSX.Element {
  const { t } = useTranslation();
  const meta = status && Object.prototype.hasOwnProperty.call(STATUS_META, status) ? STATUS_META[status] : undefined;
  if (!meta) return <span className="badge badge-neutral">{status ? t('状态未知') : '—'}</span>;
  return <span className={meta.cls}>{t(meta.label)}</span>;
}

/** ¥ 金额（两位小数 + 千分位）。 */
function fmtMoney(n?: number | null, locale?: string): string {
  const v = Number(n);
  if (n == null || !Number.isFinite(v)) return '—';
  return formatCurrency(v, locale, 'CNY');
}

/** 额度数（整数 + 千分位）。 */
function fmtQuota(n?: number | null, locale?: string): string {
  const v = Number(n);
  if (n == null || !Number.isFinite(v)) return '—';
  return formatNumber(Math.round(v), locale);
}

/** unix 秒 → 本地时间；空值显示 —。 */
function fmtTime(ts?: number | null, locale?: string): string {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleString(locale || undefined, { hour12: false });
}

/* ────────────────────────── 当前套餐概览 ────────────────────────── */

function SubscriptionOverview(): JSX.Element | null {
  const { t } = useTranslation();
  const [subs, setSubs] = useState<UserSubscriptionItem[]>([]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await api.subscriptionSelf();
        // P2-5：形状变更不再静默空白（开发态 console.error）
        if (alive) setSubs(asArray<UserSubscriptionItem>(res.data, '我的订阅概览'));
      } catch {
        // 概览是附加信息：接口不可用时静默隐藏，不影响订单主流程
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const active = subs.filter((s) => s.status === 'active');
  if (active.length === 0) return null;

  return (
    <div className="ord-overview" aria-label={t('当前套餐')}>
      {active.map((s) => (
        <div key={s.id} className="ord-overview-chip">
          <span className="ord-overview-name">{s.plan_name || s.plan_id}</span>
          <span className="ord-overview-meta">
            {t('额度')} <QuotaAmount value={s.amount_used} /> /{' '}
            {Number(s.amount_total) > 0 ? <QuotaAmount value={s.amount_total} /> : t('不限')}
            {' · '}
            {t('到期')} {fmtTime(s.end_time)}
          </span>
        </div>
      ))}
    </div>
  );
}

/** 只刷新当前订单列表，不触发任何支付操作；失败时保留最近一次成功的快照。 */
function useOrderRows<T>(read: () => Promise<{ success?: boolean; data?: T[] | null }>) {
  const [data, setData] = useState<T[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const res = await read();
        if (res?.success === false || !Array.isArray(res?.data)) {
          if (alive) setFailed(true);
          return;
        }
        if (alive) {
          setData(res.data);
          setFailed(false);
        }
      } catch {
        if (alive) setFailed(true);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [read, reload]);

  const refresh = (): void => {
    if (loading) return;
    setLoading(true);
    setReload((value) => value + 1);
  };
  return { data, loading, failed, refresh };
}

/* ────────────────────────── 充值订单 Tab ────────────────────────── */

function MyTopUpPanel(): JSX.Element {
  const { t, i18n } = useTranslation();
  const { data, loading, failed, refresh } = useOrderRows<OrderItem>(api.myOrders);
  const rows = data ?? [];
  const [detail, setDetail] = useState<OrderItem | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = usePageSize(tablePageSizeKey('my-orders-topup'), CLIENT_PAGE_SIZES, 20);

  const openDetail = (row: OrderItem): void => {
    setDetail(row);
    setDetailOpen(true);
  };

  // 客户端分页切片（'all' 档不分页）
  const totalPages = pageSize === 'all' ? 1 : Math.max(1, Math.ceil(rows.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedRows = pageSize === 'all'
    ? rows
    : rows.slice((safePage - 1) * pageSize, safePage * pageSize);

  return (
    <>
      <Card
        title={
          <>
            {t('充值订单')}
            {data !== null && <span className="ord-count">({rows.length})</span>}
          </>
        }
        actions={<Button variant="outline" size="sm" onClick={refresh} disabled={loading}>
          {loading ? t('刷新中…') : failed ? t('重试') : t('刷新列表')}
        </Button>}
        bodyClassName="ord-body"
      >
        {failed && (
          <div className="error-message" role="alert" style={{ margin: '10px 14px' }}>
            {rows.length > 0 ? t('刷新失败，显示上次数据') : t('加载失败，请稍后重试')}
          </div>
        )}
        {loading && data === null ? (
          <div className="ord-skel">
            <SkeletonTable columns={6} rows={6} />
          </div>
        ) : rows.length === 0 && failed ? null : rows.length === 0 ? (
          <div className="ord-empty">
            <EmptyState message={t('暂无充值订单')} />
          </div>
        ) : (
          <div className="table-wrapper">
            <table className="dense-table">
              <thead>
                <tr>
                  <th>{t('订单号')}</th>
                  <th className="ta-right">{t('面值')}</th>
                  <th className="ta-right">{t('实付')}</th>
                  <th className="ta-center">{t('状态')}</th>
                  <th>{t('创建时间')}</th>
                  <th className="ta-center">{t('操作')}</th>
                </tr>
              </thead>
              <tbody>
                {pagedRows.map((o, i) => (
                  <tr key={o.trade_no ?? o.id ?? i}>
                    <td>
                      <button
                        type="button"
                        className="ord-no"
                        title={o.trade_no}
                        onClick={() => openDetail(o)}
                      >
                        {o.trade_no || '—'}
                      </button>
                    </td>
                    <td className="ta-right">{fmtMoney(o.amount, i18n.language)}</td>
                    <td className="ta-right">{fmtMoney(o.money, i18n.language)}</td>
                    <td className="ta-center">
                      <StatusBadge status={o.status} />
                    </td>
                    <td>{fmtTime(o.create_time, i18n.language)}</td>
                    <td className="ta-center">
                      <span className="ord-actions">
                        <button
                          type="button"
                          className="btn btn-outline btn-sm"
                          onClick={() => openDetail(o)}
                        >
                          {t('查看')}
                        </button>
                        <OrderSupportLink orderNo={o.trade_no} />
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <TablePaginationFooter
              total={rows.length}
              page={safePage}
              totalPages={totalPages}
              size={pageSize}
              onSizeChange={setPageSize}
              onPageChange={setPage}
            />
          </div>
        )}
      </Card>

      <Modal
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        title={t('充值订单详情')}
        size="md"
        footer={supportOrderNumber(detail?.trade_no) ? <OrderSupportLink orderNo={detail?.trade_no} /> : undefined}
      >
        {detail && (
          <dl className="ord-detail-grid">
            <dt>{t('订单号')}</dt>
            <dd className="ord-mono">{detail.trade_no || '—'}</dd>
            <dt>{t('面值')}</dt>
            <dd>{fmtMoney(detail.amount, i18n.language)}</dd>
            <dt>{t('实付')}</dt>
            <dd>{fmtMoney(detail.money, i18n.language)}</dd>
            <dt>{t('到账额度')}</dt>
            <dd>{fmtQuota(detail.quota, i18n.language)}</dd>
            <dt>{t('支付方式')}</dt>
            <dd>{detail.payment_method ? t(Object.prototype.hasOwnProperty.call(PAY_METHOD_LABEL, detail.payment_method) ? PAY_METHOD_LABEL[detail.payment_method] : '支付方式未知') : '—'}</dd>
            <dt>{t('状态')}</dt>
            <dd>
              <StatusBadge status={detail.status} />
            </dd>
            <dt>{t('创建时间')}</dt>
            <dd>{fmtTime(detail.create_time, i18n.language)}</dd>
            <dt>{t('支付时间')}</dt>
            <dd>{fmtTime(detail.paid_time, i18n.language)}</dd>
          </dl>
        )}
      </Modal>
    </>
  );
}

/* ────────────────────────── 订阅订单 Tab ────────────────────────── */

function MySubscriptionPanel(): JSX.Element {
  const { t, i18n } = useTranslation();
  const { data, loading, failed, refresh } = useOrderRows<SubscriptionOrderItem>(api.mySubscriptionOrders);
  const rows = data ?? [];
  const [detail, setDetail] = useState<SubscriptionOrderItem | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = usePageSize(tablePageSizeKey('my-orders-sub'), CLIENT_PAGE_SIZES, 20);

  const openDetail = (row: SubscriptionOrderItem): void => {
    setDetail(row);
    setDetailOpen(true);
  };

  const totalPages = pageSize === 'all' ? 1 : Math.max(1, Math.ceil(rows.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedRows = pageSize === 'all'
    ? rows
    : rows.slice((safePage - 1) * pageSize, safePage * pageSize);

  return (
    <>
      <Card
        title={
          <>
            {t('订阅订单')}
            {data !== null && <span className="ord-count">({rows.length})</span>}
          </>
        }
        actions={<Button variant="outline" size="sm" onClick={refresh} disabled={loading}>
          {loading ? t('刷新中…') : failed ? t('重试') : t('刷新列表')}
        </Button>}
        bodyClassName="ord-body"
      >
        {failed && (
          <div className="error-message" role="alert" style={{ margin: '10px 14px' }}>
            {rows.length > 0 ? t('刷新失败，显示上次数据') : t('加载失败，请稍后重试')}
          </div>
        )}
        {loading && data === null ? (
          <div className="ord-skel">
            <SkeletonTable columns={6} rows={6} />
          </div>
        ) : rows.length === 0 && failed ? null : rows.length === 0 ? (
          <div className="ord-empty">
            <EmptyState message={t('暂无订阅订单')} />
          </div>
        ) : (
          <div className="table-wrapper">
            <table className="dense-table">
              <thead>
                <tr>
                  <th>{t('订单号')}</th>
                  <th>{t('周期')}</th>
                  <th className="ta-right">{t('订单金额')}</th>
                  <th className="ta-center">{t('订单状态')}</th>
                  <th>{t('创建时间')}</th>
                  <th className="ta-center">{t('操作')}</th>
                </tr>
              </thead>
              <tbody>
                {pagedRows.map((o, i) => (
                  <tr key={o.order_no ?? i}>
                    <td>
                      <button
                        type="button"
                        className="ord-no"
                        title={o.order_no}
                        onClick={() => openDetail(o)}
                      >
                        {o.order_no || '—'}
                      </button>
                    </td>
                    <td>{o.period || '—'}</td>
                    <td className="ta-right">{fmtMoney(o.amount, i18n.language)}</td>
                    <td className="ta-center">
                      <StatusBadge status={o.status} />
                    </td>
                    <td>{fmtTime(o.create_time, i18n.language)}</td>
                    <td className="ta-center">
                      <span className="ord-actions">
                        <button
                          type="button"
                          className="btn btn-outline btn-sm"
                          onClick={() => openDetail(o)}
                        >
                          {t('查看')}
                        </button>
                        <OrderSupportLink orderNo={o.order_no} />
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <TablePaginationFooter
              total={rows.length}
              page={safePage}
              totalPages={totalPages}
              size={pageSize}
              onSizeChange={setPageSize}
              onPageChange={setPage}
            />
          </div>
        )}
      </Card>

      <Modal
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        title={t('订阅订单详情')}
        size="md"
        footer={supportOrderNumber(detail?.order_no) ? <OrderSupportLink orderNo={detail?.order_no} /> : undefined}
      >
        {detail && (
          <dl className="ord-detail-grid">
            <dt>{t('订单号')}</dt>
            <dd className="ord-mono">{detail.order_no || '—'}</dd>
            <dt>{t('订单类型')}</dt>
            <dd>{detail.order_type ? t(Object.prototype.hasOwnProperty.call(ORDER_TYPE_LABEL, detail.order_type) ? ORDER_TYPE_LABEL[detail.order_type] : '订单类型未知') : '—'}</dd>
            <dt>{t('订阅计划')}</dt>
            <dd>{detail.plan_name || '—'}</dd>
            <dt>{t('周期')}</dt>
            <dd>{detail.period || '—'}</dd>
            <dt>{t('订单金额')}</dt>
            <dd>{fmtMoney(detail.amount, i18n.language)}</dd>
            <dt>{t('订单状态')}</dt>
            <dd>
              <StatusBadge status={detail.status} />
            </dd>
            <dt>{t('创建时间')}</dt>
            <dd>{fmtTime(detail.create_time, i18n.language)}</dd>
            <dt>{t('支付时间')}</dt>
            <dd>{fmtTime(detail.paid_time, i18n.language)}</dd>
          </dl>
        )}
      </Modal>
    </>
  );
}

/* ────────────────────────── 页面 ────────────────────────── */

export default function MyOrders(): JSX.Element {
  const { t } = useTranslation();

  // 管理员不在「我的订单」看订单：他的订单统一去「订单管理」（全量视图）看。
  // 侧栏与 Ctrl+K 已隐藏本入口；这里兜住直接输 URL / 旧书签 / `/orders`
  // 旧路由的访问，落到 /orders-admin。普通用户行为完全不变。
  if (isAdmin()) return <Navigate to="/orders-admin" replace />;

  return (
    <div>
      <PageHeader
        title={t('我的订单')}
        subtitle={t('查看充值与订阅订单。选择一笔订单可查看金额、状态和时间。')}
        actions={<Link className="btn btn-outline" to="/tickets">{t('我的工单')}</Link>}
      />

      <SubscriptionOverview />

      <TabPageShell<MyOrderTab>
        ariaLabel={t('我的订单')}
        defaultKey="topup"
        items={[
          { key: 'topup', label: t('充值订单') },
          { key: 'subscription', label: t('订阅订单') },
        ]}
        panels={{
          topup: <MyTopUpPanel />,
          subscription: <MySubscriptionPanel />,
        }}
      />
    </div>
  );
}
