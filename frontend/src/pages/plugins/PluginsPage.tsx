/**
 * 插件页骨架（#2 建立；plugins-page #3 接力实现）。
 *
 * 现状是“最小但真实”的骨架：already 接 AIGX 现有真实接口（sources + installs +
 * magpie catalog），已能按六类 rail 过滤、按搜索过滤、显示真实计数与空态/错误态；
 * **不伪造任何数据或按钮**。lightweight 的卡片/列表全部只读，操作（安装/启用等）
 * 留给 #3 按 AIGX 审批流接入 —— 此骨架刻意不放任何“点了没反应”的按钮。
 *
 * 契约（#3 改这里时保持）：
 * - 入口是命名导出 `PluginsPage`（index.ts 已 re-export，App.tsx 已懒加载）。
 * - 当前 rail 读自 `?rail=`（兼容旧 /plugin-workspace/:rail 重定向）；非法值回退 installed。
 * - 数据/计数取 `./mappers` 的纯函数；rail 文案取 `./docs` 的中文原文 key。
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import PageHeader from '../../components/PageHeader';
import { Badge, Button, SkeletonList } from '../../components/ui';
import { listPluginInstalls, listPluginSources, type PluginInstall, type PluginSource } from '../../api/pluginCenter';
import {
  failedResource,
  type Resource,
} from '../../components/plugins/workspace/types';
import { useMagpieCatalog } from '../../components/plugins/useMagpieCatalog';
import {
  PLUGIN_RAIL_HINT,
  PLUGIN_RAIL_KEYS,
  PLUGIN_RAIL_LABEL,
  isPluginRailKey,
  type PluginRailKey,
} from './docs';
import { buildPluginRows, countRows, type PluginRow } from './mappers';
import './PluginsPage.css';

function settle<T>(promise: Promise<T>): Promise<Resource<T>> {
  return promise.then(
    (value): Resource<T> => ({ kind: 'ready', value }),
    (error: unknown): Resource<T> => failedResource(error) as Resource<T>,
  );
}

type NativeData = {
  sources: Resource<PluginSource[]>;
  installs: Resource<PluginInstall[]>;
};

const INITIAL: NativeData = { sources: { kind: 'loading' }, installs: { kind: 'loading' } };

/** 当前 rail 的过滤口径。未知安装状态的行在“已安装/可更新/异常” rail 里不出现（诚实）。 */
function rowsForRail(rows: readonly PluginRow[], rail: PluginRailKey): readonly PluginRow[] {
  switch (rail) {
    case 'installed': return rows.filter((r) => r.installed === true);
    case 'updatable': return rows.filter((r) => r.installed === true && r.updatable);
    case 'error': return rows.filter((r) => r.installed === true && r.errored);
    case 'providers': return rows;
    // 定时任务 / 用量采集由各 pane（#4）提供；骨架阶段为空，不伪造。
    case 'scheduled':
    case 'collectors':
    default: return [];
  }
}

function RailBadge({ count, tone }: { count: number | null; tone?: 'warning' | 'danger' }) {
  if (count === null || count === 0) return null;
  return <Badge tone={tone ?? 'neutral'}>{count}</Badge>;
}

export function PluginsPage(): JSX.Element {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const railParam = params.get('rail');
  const rail: PluginRailKey = isPluginRailKey(railParam) ? railParam : 'installed';

  const [data, setData] = useState<NativeData>(INITIAL);
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState('');
  const magpie = useMagpieCatalog(true);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setData(INITIAL);
    Promise.all([
      settle(listPluginSources(controller.signal)),
      settle(listPluginInstalls(controller.signal)),
    ]).then(([sources, installs]) => {
      if (active) setData({ sources, installs });
    });
    return () => { active = false; controller.abort(); };
  }, [reload]);

  const rows = useMemo(() => {
    const sources = data.sources.kind === 'ready' ? data.sources.value : [];
    // 安装接口不可用时传 null（未知），不能传空数组冒充“全未安装”。
    const installs = data.installs.kind === 'ready' ? data.installs.value : null;
    const magpieEntries = magpie.resource.kind === 'ready' ? magpie.resource.catalog.entries : [];
    return buildPluginRows(sources, installs, magpieEntries);
  }, [data, magpie.resource]);

  const counts = useMemo(() => countRows(rows), [rows]);
  const railCount = (key: PluginRailKey): number | null => {
    switch (key) {
      case 'installed': return counts.installed;
      case 'updatable': return counts.updatable;
      case 'error': return counts.error;
      case 'providers': return counts.total;
      case 'scheduled':
      case 'collectors': return null; // #4 提供真实计数前保持“未提供”，不显示假 0
      default: return null;
    }
  };

  const keyword = query.trim().toLocaleLowerCase();
  const visible = useMemo(() => {
    const list = rowsForRail(rows, rail);
    return keyword ? list.filter((r) => r.searchText.includes(keyword)) : list;
  }, [rows, rail, keyword]);

  const changeRail = (next: PluginRailKey) => {
    const nextParams = new URLSearchParams(params);
    nextParams.set('rail', next);
    setParams(nextParams, { replace: true });
  };

  const loading = data.sources.kind === 'loading' || data.installs.kind === 'loading';
  const failed = data.sources.kind !== 'ready' || data.installs.kind !== 'ready';

  return (
    <div className="plugins-page" data-testid="plugins-page" data-rail={rail}>
      <PageHeader
        title={t('插件')}
        subtitle={t('按 A2A 插件页的六类视图组织：已安装、可更新、启动异常、提供商、定时任务与用量采集。后端未提供的能力会明确标注不可用，不伪造数据或操作。')}
      />

      <div className="plugins-page-layout">
        <nav className="plugins-rail" aria-label={t('插件分类')}>
          {PLUGIN_RAIL_KEYS.map((key) => (
            <button
              key={key}
              type="button"
              className="plugins-rail-item"
              aria-current={key === rail ? 'page' : undefined}
              onClick={() => changeRail(key)}
            >
              <span className="plugins-rail-label">{t(PLUGIN_RAIL_LABEL[key])}</span>
              <RailBadge
                count={railCount(key)}
                tone={key === 'error' ? 'danger' : key === 'updatable' ? 'warning' : undefined}
              />
            </button>
          ))}
        </nav>

        <section className="plugins-main" aria-live="polite">
          <header className="plugins-main-head">
            <div>
              <h2 className="plugins-main-title">
                {t(PLUGIN_RAIL_LABEL[rail])}
                {visible.length > 0 && <span className="plugins-count">{t('{{count}} 个', { count: visible.length })}</span>}
              </h2>
              <p className="plugins-main-hint">{t(PLUGIN_RAIL_HINT[rail])}</p>
            </div>
            <div className="plugins-main-tools">
              <input
                type="search"
                className="plugins-search"
                placeholder={t('搜索插件')}
                aria-label={t('搜索插件')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <Button variant="outline" size="sm" onClick={() => setReload((n) => n + 1)}>
                {t('刷新')}
              </Button>
            </div>
          </header>

          {loading ? (
            <SkeletonList rows={4} />
          ) : failed ? (
            <div className="plugins-empty" role="status">
              <p>{t('插件数据暂时不可用，请稍后重试。')}</p>
              <Button variant="outline" size="sm" onClick={() => setReload((n) => n + 1)}>
                {t('重新加载')}
              </Button>
            </div>
          ) : visible.length === 0 ? (
            <div className="plugins-empty" role="status">
              <p>{t('当前分类下没有插件。')}</p>
            </div>
          ) : (
            <ul className="plugins-grid">
              {visible.map((row) => (
                <li key={row.key} className="plugins-card">
                  <div className="plugins-card-head">
                    <span className="plugins-card-name">{row.name}</span>
                    <Badge tone={row.installed === true ? 'success' : row.installed === null ? 'warning' : 'neutral'}>
                      {row.installed === true ? t('已安装') : row.installed === null ? t('安装状态未确认') : t('未安装')}
                    </Badge>
                  </div>
                  {row.version && <p className="plugins-card-meta">{t('版本')}：{row.version}</p>}
                  {row.sourceName && <p className="plugins-card-meta">{row.sourceName}</p>}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

export default PluginsPage;
