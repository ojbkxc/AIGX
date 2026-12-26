import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { dailyReading, type DailyUsageProps } from './dailyUsage';

export default function AccountDailyUsage(props:DailyUsageProps) {
  const {t,i18n}=useTranslation();
  const [,tick]=useState(0);
  const r=dailyReading(props, Date.now());
  const resets=r?.resets_at_ms;
  useEffect(()=>{
    if(!resets) return;
    const timer=setTimeout(()=>tick(n=>n+1),Math.max(0,resets-Date.now()));
    return ()=>clearTimeout(timer);
  },[resets]);
  if(!r) return <span className="pa-muted" title={t('缺少与本地今日一致的供应商用量读数；不按余额变化推算。')}>{t('—')}</span>;
  return <span title={t('供应商报告的当日已用量，不是 AIGX 扣费。')}>{r.used} {r.unit}
    {' · '}<time dateTime={new Date(r.checked_at_ms).toISOString()}>{new Date(r.checked_at_ms).toLocaleTimeString(i18n?.language || undefined)}</time></span>;
}
