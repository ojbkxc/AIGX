import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { AlertTriangle } from 'lucide-react';
import type { ChannelHealthRow } from '../../hooks/useDashboard';
import './AnomalyAlerts.css';

export interface ChannelAnomaly {
  id: string;
  name: string;
  /** 已翻译前的判据码，供组件用 t() 渲染 */
  code: 'breaker_open' | 'breaker_halfopen' | 'high_error_rate' | 'empty_replies';
  /** 判据数值（错误率百分比 / 连续空回复次数），用于文案插值 */
  value?: number;
}

/** 错误率告警阈值（%）与最少样本量：样本太少时不报，避免偶发一次失败就刷屏。 */
export const ERROR_RATE_ALERT_PERCENT = 20;
export const ERROR_RATE_MIN_SAMPLES = 10;
/** 连续空回复告警阈值。 */
export const EMPTY_REPLY_ALERT_COUNT = 3;

function errorRateOf(c: ChannelHealthRow): number {
  const totalReq = c.total_requests ?? 0;
  if (c.error_rate != null && Number.isFinite(c.error_rate)) return c.error_rate;
  if (totalReq <= 0) return 0;
  return ((totalReq - (c.success_count ?? 0)) / totalReq) * 100;
}

/**
 * 从已加载的渠道健康数据派生异常提醒（纯函数，不额外发请求）。
 * 只看启用中的渠道；每条异常给出判据码与数值，文案由组件层翻译。
 */
export function deriveChannelAnomalies(rows: ChannelHealthRow[]): ChannelAnomaly[] {
  const out: ChannelAnomaly[] = [];
  for (const row of rows) {
    if (row.status !== 'enabled') continue;
    const id = String(row.id ?? row.name ?? '');
    const name = row.name || id;
    if (!id) continue;
    const breaker = String(row.circuit_breaker || 'closed').toLowerCase();
    if (breaker === 'open') {
      out.push({ id, name, code: 'breaker_open' });
      continue;
    }
    if (breaker === 'halfopen') {
      out.push({ id, name, code: 'breaker_halfopen' });
    }
    const total = row.total_requests ?? 0;
    const rate = errorRateOf(row);
    if (total >= ERROR_RATE_MIN_SAMPLES && rate >= ERROR_RATE_ALERT_PERCENT) {
      out.push({ id, name, code: 'high_error_rate', value: Math.round(rate) });
    }
    if (typeof row.consecutive_empty === 'number' && row.consecutive_empty >= EMPTY_REPLY_ALERT_COUNT) {
      out.push({ id, name, code: 'empty_replies', value: row.consecutive_empty });
    }
  }
  return out;
}

const CODE_LABEL: Record<ChannelAnomaly['code'], string> = {
  breaker_open: '熔断已打开',
  breaker_halfopen: '熔断半开',
  high_error_rate: '错误率 {{rate}}%',
  empty_replies: '连续 {{n}} 次空回复',
};

export default function AnomalyAlerts({
  rows,
  pending,
  error,
  onRetry,
}: {
  rows: ChannelHealthRow[] | null | undefined;
  pending: boolean;
  error: boolean;
  onRetry: () => void;
}): JSX.Element | null {
  const { t } = useTranslation();
  if (pending) return null;
  if (error) {
    return (
      <section className="anomaly-alerts" aria-label={t('异常提醒')}>
        <p role="alert">{t('渠道健康数据读取失败，无法生成异常提醒。')}{' '}
          <button type="button" className="btn btn-outline btn-sm" onClick={onRetry}>{t('重试')}</button>
        </p>
      </section>
    );
  }
  const anomalies = deriveChannelAnomalies(rows ?? []);
  if (anomalies.length === 0) return null;
  return (
    <section className="anomaly-alerts" aria-label={t('异常提醒')}>
      <h2 className="anomaly-alerts-title">
        <AlertTriangle size={16} aria-hidden="true" />
        {t('异常提醒')}
        <span className="anomaly-alerts-count">{t('{{n}} 项', { n: anomalies.length })}</span>
      </h2>
      <ul className="anomaly-alerts-list">
        {anomalies.map((item, index) => (
          <li key={`${item.id}-${item.code}-${index}`}>
            <span className="anomaly-alerts-name">{item.name}</span>
            <span className="anomaly-alerts-reason">
              {item.code === 'high_error_rate'
                ? t(CODE_LABEL[item.code], { rate: item.value ?? 0 })
                : item.code === 'empty_replies'
                  ? t(CODE_LABEL[item.code], { n: item.value ?? 0 })
                  : t(CODE_LABEL[item.code])}
            </span>
          </li>
        ))}
      </ul>
      <Link className="anomaly-alerts-link" to="/channels?tab=health">{t('查看渠道健康')}</Link>
    </section>
  );
}
