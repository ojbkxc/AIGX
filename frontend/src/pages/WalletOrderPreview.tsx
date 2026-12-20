import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { AlertTriangle, Columns3, Receipt } from 'lucide-react';
import QuotaAmount from '../components/QuotaAmount';
import { Button, Card, EmptyState, Tooltip } from '../components/ui';
import TableColumnSettings from '../components/ui/TableColumnSettings';
import { useColumnResize } from '../components/ui/useColumnResize';
import { tableColcfgKey } from '../lib/storage-keys';
import { formatDateTime } from '../lib/format';
import { walletOrderStatus } from '../lib/wallet-return';
import {
  applyTableColumns,
  readTableColumns,
  resetTableColumns,
  writeTableColumns,
  type TableColumnDef,
  type TableColumnItem,
  type TableColumnState,
} from '../lib/tableColumns';

export interface WalletOrder {
  trade_no: string;
  money?: number;
  amount?: number;
  quota?: number | null;
  payment_method?: string;
  status?: string;
  create_time?: number;
}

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

interface WalletOrderPreviewProps {
  visible: boolean;
  orders: readonly WalletOrder[];
  ordersLoading: boolean;
  ordersFailed: boolean;
  onRetry: () => void;
  fmtYuan: (amount: number) => string;
  yuanOf: (quota: number) => number;
}

export default function WalletOrderPreview({
  visible, orders, ordersLoading, ordersFailed, onRetry, fmtYuan, yuanOf,
}: WalletOrderPreviewProps): JSX.Element | null {
  const { t, i18n } = useTranslation();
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

  // Keep column controls mounted at the workspace level, even when this card is hidden.
  if (!visible) return null;
  // /api/orders/me already returns orders newest-first by create_time.
  const recentOrders = orders.slice(0, WALLET_ORDER_PREVIEW_LIMIT);

  return (
    <Card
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
            <Button variant="outline" size="sm" onClick={() => onRetry()}>
              {t('重试')}
            </Button>
          }
        />
      ) : orders.length === 0 ? (
        <EmptyState message={t('暂无订单')} icon={<Receipt size={32} strokeWidth={1.6} aria-hidden="true" />} />
      ) : (
        <div className="table-wrapper table-wrapper-scroll">
          <table className="dense-table wallet-orders-table">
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
                  <td className="wallet-order-cell-no" data-col={t('订单号')}><code className="key-value wallet-order-code">{o.trade_no}</code></td>
                  )}
                  {orderKeySet.has('amount') && (
                  <td data-col={t('面值')}>{o.amount != null ? fmtYuan(Number(o.amount)) : '—'}</td>
                  )}
                  {orderKeySet.has('money') && (
                  <td data-col={t('实付')}>{o.money != null ? fmtYuan(Number(o.money)) : '—'}</td>
                  )}
                  {orderKeySet.has('quota') && (
                  <td data-col={t('到账额度')}>
                    {o.quota != null && o.quota > 0
                      ? <><QuotaAmount value={o.quota} unit />（≈{fmtYuan(yuanOf(o.quota))}）</>
                      : '—'}
                  </td>
                  )}
                  {orderKeySet.has('pay') && (
                  <td data-col={t('支付方式')}>{o.payment_method}</td>
                  )}
                  {orderKeySet.has('status') && (
                  <td className="wallet-order-cell-status" data-col={t('状态')}>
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
                  <td data-col={t('创建时间')}>{formatDateTime(o.create_time, i18n.language)}</td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
