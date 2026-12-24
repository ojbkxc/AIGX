import {useTranslation} from 'react-i18next';
import {periods, type QuotaWindow} from './readQuotaWindows';

/** Windows can overlap. Never derive a balance, fee or daily burn from them. */
export default function AccountQuotaWindows({rows}:{rows: QuotaWindow[]}) {
  const {t,i18n}=useTranslation();
  if (!rows.length) return null;
  return <ol aria-label={t('用量窗口')}>{rows.map((r,i)=>{
    const label=periods.get(r.window)!;
    const unit=r.unit ? ' '+r.unit : '';
    return <li key={i}><strong>{r.groupIndex ? t('分组')+' '+r.groupIndex+' · ' : ''}{r.window.startsWith('mcp_')?'MCP · ':''}{t(label)}</strong>
      <dl className="pa-row-detail">
        {r.unlimited && <div><dt>{t('总额')}</dt><dd>{t('不限')}</dd></div>}
        {r.remaining!==undefined && <div><dt>{t('剩余')}</dt><dd>{r.remaining}{unit}</dd></div>}
        {r.remainingPercent!==undefined && <div><dt>{t('剩余')}</dt><dd>{r.remainingPercent}%</dd></div>}
        {r.used!==undefined && <div><dt>{t('已用')}</dt><dd>{r.used}{unit}</dd></div>}
        {r.limit!==undefined && <div><dt>{t('总额')}</dt><dd>{r.limit}{unit}</dd></div>}
        {r.resetsAt!==undefined && <div><dt>{t('重置')}</dt><dd><time dateTime={new Date(r.resetsAt).toISOString()}>{new Date(r.resetsAt).toLocaleString(i18n?.language || undefined)}</time></dd></div>}
      </dl></li>;
  })}</ol>;
}
