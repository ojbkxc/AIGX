import {useTranslation} from 'react-i18next';
import {periods, type QuotaWindow} from './readQuotaWindows';
import {hasActiveWindowCountdown} from './usageWindowCountdown';

/** Windows can overlap. Never derive a balance, fee or daily burn from them. */
export default function AccountQuotaWindows({rows, referenceNow}:{rows: QuotaWindow[]; referenceNow?: number}) {
  const {t,i18n}=useTranslation();
  if (!rows.length) return null;
  const nowRef = referenceNow ?? Date.now();
  return <ol aria-label={t('用量窗口')}>{rows.map((r,i)=>{
    const label=periods.get(r.window)!;
    const unit=r.unit ? ' '+r.unit : '';
    const activeReset=hasActiveWindowCountdown({unlimited:r.unlimited, resetsAtMs:r.resetsAt, remainingPercent:r.remainingPercent, windowSeconds:r.windowSeconds, windowCode:r.window, countdownActive:r.countdownActive}, nowRef);
    const showFullHint=!activeReset && r.remainingPercent!==undefined && r.remainingPercent>=100 && r.resetsAt!==undefined;
    return <li key={i}><strong>{r.groupIndex ? t('分组')+' '+r.groupIndex+' · ' : ''}{r.window.startsWith('mcp_')?'MCP · ':''}{t(label)}</strong>
      <dl className="pa-row-detail">
        {r.unlimited && <div><dt>{t('总额')}</dt><dd>{t('不限')}</dd></div>}
        {r.remaining!==undefined && <div><dt>{t('剩余')}</dt><dd>{r.remaining}{unit}</dd></div>}
        {r.remainingPercent!==undefined && <div><dt>{t('剩余')}</dt><dd>{r.remainingPercent}%</dd></div>}
        {r.used!==undefined && <div><dt>{t('已用')}</dt><dd>{r.used}{unit}</dd></div>}
        {r.limit!==undefined && <div><dt>{t('总额')}</dt><dd>{r.limit}{unit}</dd></div>}
        {activeReset && r.resetsAt!==undefined && <div><dt>{t('重置')}</dt><dd><time dateTime={new Date(r.resetsAt).toISOString()}>{new Date(r.resetsAt).toLocaleString(i18n?.language || undefined)}</time></dd></div>}
        {showFullHint && <div><dt>{t('重置')}</dt><dd>{t('当前满额，无需等待恢复')}</dd></div>}
      </dl></li>;
  })}</ol>;
}
