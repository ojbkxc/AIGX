import { useEffect, useRef, useState } from 'react';
import Button from '../../../components/ui/Button';
import { querySingleAccountUsage, type ProviderUsageItem } from '../api';
import { matchedUsage, usageSummary } from '../safeUsageReadings';
import type { Account } from '../types';
import UsageDetailModal from './UsageDetailModal';
import { compactUsageSummary } from './usageParsing';
import { errorReason, useCellsT } from './utils';
import './cells.css';

export type AccountBalanceButtonProps = {
  account: Account;
  /** 点击「明细」时额外通知父组件（组件自身默认也会打开 UsageDetailModal）。 */
  onOpenDetail?: (accountId: string) => void;
  /** 查询得到新读数时同步给父组件（便于父组件缓存/批量弹层复用）。 */
  onUsageItemChange?: (accountId: string, item: ProviderUsageItem | null) => void;
  /** 外部批量查询已拿到的读数（未本地查询过时优先展示）。 */
  initialItem?: ProviderUsageItem | null;
  disabled?: boolean;
  /** 默认 true：组件内置 UsageDetailModal；父组件自行托管详情弹层时可传 false。 */
  renderOwnModal?: boolean;
  /** 表格 usage 列已显示同一摘要时置 true，避免同一行出现两份「余额: X」。 */
  hideSummary?: boolean;
};

export default function AccountBalanceButton({
  account,
  onOpenDetail,
  onUsageItemChange,
  initialItem = null,
  disabled = false,
  renderOwnModal = true,
  hideSummary = false,
}: AccountBalanceButtonProps) {
  const t = useCellsT();
  const supplied = initialItem && matchedUsage([account], [initialItem]).length === 1 ? initialItem : null;
  const scope = JSON.stringify([account.tenant_id, account.provider, account.id, account.generation, account.revision]);
  const [saved, setSaved] = useState<{ scope: string; item: ProviderUsageItem | null }>({ scope, item: supplied });
  const item = saved.scope === scope ? saved.item : null;
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState('');
  const [detailOpen, setDetailOpen] = useState(false);
  const pendingRef = useRef<AbortController | null>(null);

  const prior = useRef({ scope, initialItem });
  useEffect(() => {
    const changedScope = prior.current.scope !== scope;
    const stale = changedScope && prior.current.initialItem === initialItem;
    prior.current = { scope, initialItem };
    if (changedScope) {
      pendingRef.current?.abort();
      pendingRef.current = null;
      setLoading(false);
      setErrorText('');
      setDetailOpen(false);
    }
    if (changedScope || supplied) setSaved({ scope, item: stale ? null : supplied });
  }, [scope, initialItem, supplied]);

  useEffect(() => () => {
    pendingRef.current?.abort();
    pendingRef.current = null;
  }, []);

  const run = async () => {
    if (disabled) return;
    // 重查语义对齐 A2A：停止旧查询，按当前配置重新查询。
    pendingRef.current?.abort();
    const controller = new AbortController();
    pendingRef.current = controller;
    setLoading(true);
    setErrorText('');
    try {
      const row = await querySingleAccountUsage(controller.signal, account.id);
      if (controller.signal.aborted || pendingRef.current !== controller) return;
      const matched = matchedUsage([account], [row]);
      if (!matched.length) {
        setErrorText(t('余额 / 用量查询失败。'));
        setLoading(false);
        pendingRef.current = null;
        return;
      }
      setSaved({ scope, item: row });
      onUsageItemChange?.(account.id, row);
      setLoading(false);
      pendingRef.current = null;
    } catch (error) {
      if (controller.signal.aborted || pendingRef.current !== controller) return;
      pendingRef.current = null;
      setLoading(false);
      setErrorText(errorReason(error) || t('余额 / 用量查询失败。'));
    }
  };

  const cancel = () => {
    const controller = pendingRef.current;
    pendingRef.current = null;
    controller?.abort();
    setLoading(false);
    setErrorText('');
  };

  const summary = item ? compactUsageSummary(item, usageSummary(item, t), t) : '';

  return (
    <div className="pa-cell-stack">
      <div className="pa-cell-box">
        {loading ? (
          <>
            <Button size="xs" variant="outline" disabled loading>{t('查询中…')}</Button>
            <Button size="xs" variant="ghost" onClick={cancel}>{t('取消')}</Button>
          </>
        ) : item ? (
          <>
            <Button size="xs" variant="ghost" disabled={disabled} onClick={() => void run()} title={t('重新查询该账号余额')}>{t('重查')}</Button>
            {item.supported ? (
              <Button size="xs" variant="ghost" onClick={() => { setDetailOpen(true); onOpenDetail?.(account.id); }}>{t('明细')}</Button>
            ) : null}
          </>
        ) : (
          <Button size="xs" variant="outline" disabled={disabled} onClick={() => void run()} title={t('查询该账号剩余余额')}>
            {errorText ? t('重试') : t('余额')}
          </Button>
        )}
      </div>

      {item && !errorText && !(hideSummary && item.supported) ? (
        item.supported ? (
          <span className="pa-cell-muted" title={summary}>{summary}</span>
        ) : (
          <span className="pa-cell-muted" role="status">
            {t('暂不支持')}{item.reason ? ` · ${item.reason}` : ''}{item.message ? ` · ${item.message}` : ''}
          </span>
        )
      ) : null}

      {errorText ? (
        <p role="alert" className="pa-cell-error">{t('查询失败：{{reason}}', { reason: errorText })}</p>
      ) : null}

      {renderOwnModal ? (
        <UsageDetailModal
          open={detailOpen}
          account={account}
          item={item}
          loading={loading}
          onClose={() => setDetailOpen(false)}
          onRefresh={() => { void run(); }}
        />
      ) : null}
    </div>
  );
}
