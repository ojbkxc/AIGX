import { useTranslation } from 'react-i18next';
import { routeReasonText, type RouteImpact } from '../../api/pluginRouteNetwork';

export default function RouteImpactModels({impact,labels}:{impact:RouteImpact;labels:Map<string,string>}) {
  const {t}=useTranslation();
  return <>
          {!impact.changes.length && <p>{t('没有变化的模型候选。')}</p>}
          {impact.changes.map(m => <div key={m.alias} className="pr-impact">
            <strong>{m.alias}</strong> · {t('可用插件线路')} {m.before} → {m.after}
            {m.beforeCandidates && <div>{[m.beforeCandidates,m.candidates].map((rows,index) => <div key={index}>
              <strong>{index === 0 ? t('保存前：可用候选顺序') : t('保存后：可用候选顺序')}</strong>
              {rows.some(c => c.eligible) ? <ol>{rows.filter(c => c.eligible).map((c,i) => <li key={i}>
                <code>{c.account_id}</code> · {c.model_id}{c.channel_name && <> · {c.channel_name}</>}
              </li>)}</ol> : <span>{t('无可用候选')}</span>}
            </div>)}</div>}
            {m.lost && <p className="pr-warning">{t('将失去最后一条可用插件线路')}</p>}
            <ul>{m.candidates.map((c,i) => <li key={i}><strong>{c.eligible ? (c.role === 'backup' ? t('可用备用') : t('可用主用')) : t('已排除')}</strong> · {c.model_id} · {labels.get(c.account_id) ?? c.account_id}
              {c.channel_name && <> · {c.channel_name}</>}{!c.eligible && <> · {t(routeReasonText(c.reason))} <code>{c.reason}</code></>}
            </li>)}</ul>
          </div>)}
  </>;
}
