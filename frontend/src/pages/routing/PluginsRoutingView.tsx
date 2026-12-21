/**
 * 插件路由一览（/routing?tab=plugins 顶部的只读视图）。
 *
 * 照 A2A 路由页「左栏列别名 → 右侧看该别名候选」的读音方式，但**不做编辑**：
 * 编辑（草稿预演 → 影响核对 → 保存 / 版本回滚）已由同 tab 下现有的
 * `components/routing/PluginRouting` 承担，这里再放一份写入口会出现两套
 * expected_revision 竞态。本视图只回答三件事：
 *   1. 哪些模型别名**一条可用插件线路都没有**（发布快照里全被排除）；
 *   2. 每个别名的排除原因分布（按后端原因码归组，原码照显示，便于对照日志）；
 *   3. 隔离执行器是否就绪 / 路由快照版本（发布快照口径）。
 *
 * 两个硬约束（与 PluginRouting 同口径，别在实现里破坏）：
 *   - 排除原因**只显示后端原文**，`routeReasonText` 只是翻译；未知码原样展示。
 *   - 数据没回来就说「加载中」，失败就说「无法读取」并给重试；**不填 0、不猜**。
 */
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { AlertTriangle, RefreshCw, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../components/ui';
import { object, readNetwork, request, routeReasonText, type RouteNetwork } from '../../api/pluginRouteNetwork';
import { PLUGIN_SOURCE_ID, PLUGIN_SOURCE_VERSION } from '../../api/pluginPreview';
import {
  accountLabel,
  filterModels,
  summarizeNetwork,
  type ModelRoutingSummary,
} from './pluginsRoutingData';
import { uniqueRoutingAlias } from '../../lib/routingAlias';
import './PluginsRoutingView.css';

type Status = 'loading' | 'error' | 'ready';

/** 账号标签的可见性判定与 PluginRouting 同一口径（pre_enrolled + 合法来源锁）。 */
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type RoutingOverviewSnapshot = {
  network: RouteNetwork;
  labels: ReadonlyMap<string, string>;
  labelsUnavailable: boolean;
};

export default function PluginsRoutingView({ reloadSignal = 0 }: { reloadSignal?: number }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<Status>('loading');
  const [network, setNetwork] = useState<RouteNetwork | null>(null);
  const [labels, setLabels] = useState<Map<string, string>>(new Map());
  const [labelsUnavailable, setLabelsUnavailable] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const ac = new AbortController();
    setStatus('loading');
    setNetwork(null);
    setLabels(new Map());
    setLabelsUnavailable(false);
    request(ac.signal, '/api/plugins/route-network').then(readNetwork).then((n) => {
      if (!ac.signal.aborted) { setNetwork(n); setStatus('ready'); }
    }).catch(() => { if (!ac.signal.aborted) setStatus('error'); });
    request(ac.signal).then((data) => {
      if (!Array.isArray(data.accounts)) throw new Error();
      const options = new Map<string, string>();
      for (const raw of data.accounts) {
        const a = object(raw), src = object(a?.source_lock);
        if (a?.status === 'pre_enrolled' && typeof a.id === 'string' && ACCOUNT_ID.test(a.id) &&
          typeof src?.id === 'string' && PLUGIN_SOURCE_ID.test(src.id) &&
          typeof src.version === 'string' && PLUGIN_SOURCE_VERSION.test(src.version))
          options.set(a.id, `${src.id}@${src.version} · ${a.id.slice(-8)}`);
      }
      if (!ac.signal.aborted) setLabels(options);
    }).catch(() => { if (!ac.signal.aborted) setLabelsUnavailable(true); });
    return () => ac.abort();
  }, [reload, reloadSignal]);

  const refresh = useCallback(() => setReload((x) => x + 1), []);

  if (status === 'loading') {
    return <section className="prv" aria-label={t('插件路由一览')}><p role="status">{t('加载中…')}</p></section>;
  }
  if (status === 'error' || !network) {
    return <section className="prv" aria-label={t('插件路由一览')}>
      <div className="prv-head"><h3>{t('插件路由一览')}</h3>
        <Button variant="outline" size="sm" onClick={refresh}><RefreshCw size={13} /> {t('重试')}</Button></div>
      <p className="prv-error" role="alert">{t('无法读取插件路由网络。')}</p>
    </section>;
  }

  return <PluginsRoutingOverview network={network} labels={labels} labelsUnavailable={labelsUnavailable}
    onRefresh={refresh} />;
}

/** The editor and overview consume the same saved snapshot in the routing workspace. */
export function PluginsRoutingOverview({
  network, labels, labelsUnavailable, alias, onAlias, onRefresh,
}: RoutingOverviewSnapshot & {
  alias?: string;
  onAlias?: (alias: string) => void;
  onRefresh?: () => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [localAlias, setLocalAlias] = useState('');
  const searchId = useId();
  const listId = useId();
  const summary = useMemo(() => summarizeNetwork(network), [network]);
  const visible = useMemo(() => filterModels(summary.models, query), [summary, query]);
  const selected = alias ?? localAlias;
  const current = selected
    ? uniqueRoutingAlias(summary.models, selected, row => row.publicModel)
    : visible[0];
  return <section className="prv" aria-label={t('插件路由一览')}>
    <div className="prv-head">
      <div>
        <h3>{t('插件路由一览')}</h3>
        <p className="prv-sub">
          {t('路由快照版本')} {network?.route_version}
          {' · '}{t('隔离执行器')}：{network?.runner_ready ? t('已就绪') : t('未就绪')}
          {' · '}{t('可路由模型')} {summary.routableModels}
          {summary.lostModels > 0 && <span className="prv-warn"> · {t('全部线路被排除')} {summary.lostModels}</span>}
        </p>
      </div>
      {onRefresh && <Button variant="outline" size="sm" onClick={onRefresh} aria-label={t('刷新插件路由一览')}>
        <RefreshCw size={13} /> {t('刷新')}
      </Button>}
    </div>

    {labelsUnavailable && <p className="prv-note">{t('无法读取账号名称，账号按 ID 显示。')}</p>}

    <div className="prv-layout">
      <div className="prv-rail">
        <label className="prv-search" htmlFor={searchId}>
          <Search size={13} aria-hidden="true" />
          <input id={searchId} type="search" value={query} placeholder={t('搜索模型别名')}
            onChange={(e) => setQuery(e.target.value)} />
        </label>
        {visible.length === 0
          ? <p className="prv-note">{t('没有匹配的模型别名。')}</p>
          : <ul id={listId} className="prv-list" aria-label={t('模型别名')}>
            {visible.map((m) => <li key={m.publicModel}>
              <button type="button" className={`prv-item${m.publicModel === current?.publicModel ? ' is-on' : ''}`}
                aria-current={m.publicModel === current?.publicModel || undefined} onClick={() => onAlias ? onAlias(m.publicModel) : setLocalAlias(m.publicModel)}
                title={m.publicModel}>
                <span className="prv-item-name">{m.publicModel}</span>
                {m.lostAll && <span className="prv-badge is-bad" title={t('全部线路被排除')}><AlertTriangle size={12} /></span>}
                <span className={`prv-count${m.eligibleCount ? '' : ' is-zero'}`}>
                  {m.noCandidates ? t('无候选') : `${m.eligibleCount}/${m.total}`}
                </span>
              </button>
            </li>)}
          </ul>}
      </div>
      <div className="prv-detail" aria-live="polite">
        {current ? <ModelDetail model={current} labels={labels} /> : <p className="prv-note">
          {selected ? t('此别名不在当前路由快照中。') : t('尚未配置插件路由。')}
        </p>}
      </div>
    </div>
  </section>;
}

function ModelDetail({ model, labels }: { model: ModelRoutingSummary; labels: ReadonlyMap<string, string> }) {
  const { t } = useTranslation();
  return <div className="prv-card">
    <h4>{model.publicModel}</h4>
    <p className="prv-sub">
      {t('可参与路由')} {model.eligibleCount} · {t('已排除')} {model.excludedCount}
    </p>
    {model.noCandidates && <p className="prv-note">{t('该别名没有任何已审核候选（尚未发布或未绑定路由渠道）。')}</p>}
    {model.lostAll && <p className="prv-error" role="alert">{t('该别名目前没有任何可用的插件线路。')}</p>}
    {model.reasons.length > 0 && <table className="prv-table">
      <thead><tr><th scope="col">{t('排除原因')}</th><th scope="col">{t('候选数')}</th><th scope="col">{t('涉及账号')}</th></tr></thead>
      <tbody>
        {model.reasons.map((r) => <tr key={r.reason}>
          <td>
            <span>{t(routeReasonText(r.reason))}</span>
            <code className="prv-code">{r.reason}</code>
          </td>
          <td className="prv-num">{r.count}</td>
          <td>
            <ul className="prv-accounts">
              {r.accountIds.map((id) => <li key={id} title={id}>{accountLabel(labels, id)}</li>)}
            </ul>
          </td>
        </tr>)}
      </tbody>
    </table>}
  </div>;
}
