import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, SkeletonList } from '../../ui';
import { listPluginInstalls, listPluginSources, type PluginInstall, type PluginSource } from '../../../api/pluginCenter';
import { PluginProviderGallery, type PluginProviderGalleryRow } from '../PluginProviderGallery';
import {
  describeLoadFailure,
  failedResource,
  type Resource,
  type WorkspacePanelProps,
} from './types';

type ProviderRow = PluginProviderGalleryRow & { sourceId: string; entryId: string };

function readDiscoveryPackages(value: unknown): Array<{ id: string; name: string; family: string; releases: string[] }> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
  const packages = (value as { packages?: unknown }).packages;
  if (!Array.isArray(packages)) return [];
  const rows: Array<{ id: string; name: string; family: string; releases: string[] }> = [];
  for (const item of packages) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || typeof row.name !== 'string' || typeof row.family !== 'string') continue;
    const releases: string[] = [];
    if (Array.isArray(row.releases)) {
      for (const release of row.releases) {
        if (typeof release !== 'object' || release === null) continue;
        const artifact = (release as { artifact?: unknown }).artifact;
        const version = typeof artifact === 'object' && artifact !== null
          ? (artifact as { version?: unknown }).version
          : undefined;
        if (typeof version === 'string' && version) releases.push(version);
      }
    }
    rows.push({ id: row.id, name: row.name, family: row.family, releases });
  }
  return rows;
}

function isProviderFamily(family: string): boolean {
  return family === 'agent' || family === 'web' || family === 'provider';
}

/**
 * 只读编排：把真实 sources + installs 转成画廊行。installs 为 null 表示安装记录
 * 接口不可用，此时不推断已安装状态（保持 unknown）。
 */
function providerRows(sources: readonly PluginSource[], installs: readonly PluginInstall[] | null): ProviderRow[] {
  const rows: ProviderRow[] = [];
  for (const source of sources) {
    const snapshot = source.snapshot;
    if (!snapshot) continue;
    if (snapshot.upstream_discovery !== undefined) {
      const feedKind = typeof snapshot.upstream_discovery === 'object' && snapshot.upstream_discovery !== null
        ? (snapshot.upstream_discovery as { feed_kind?: unknown }).feed_kind
        : undefined;
      const tier: 'official' | 'community' = feedKind === 'official' ? 'official' : 'community';
      for (const pkg of readDiscoveryPackages(snapshot.upstream_discovery)) {
        if (!isProviderFamily(pkg.family)) continue;
        rows.push({
          id: JSON.stringify(['a2a', source.id, pkg.id]),
          sourceId: source.id,
          entryId: pkg.id,
          name: pkg.name,
          searchTerms: [pkg.id],
          ecosystem: 'a2a',
          sourceName: source.id,
          tier,
          version: pkg.releases.length === 1 ? pkg.releases[0] : undefined,
          // 发现目录不写可安装 entries，保持已安装状态未知（fail-closed）。
        });
      }
      continue;
    }
    for (const entry of snapshot.entries) {
      if (!isProviderFamily(entry.category)) continue;
      const versions = entry.releases.map(release => release.version);
      const installed = installs === null ? undefined : installs.some(install => install.plugin_id === entry.id
        && Object.values(install.versions).some(record => record.installed
          && record.source_id === source.id
          && entry.releases.some(release => release.version === record.version && release.sha256 === record.archive_sha256)));
      const updatable = installs !== null && installs.some(install => install.plugin_id === entry.id
        && install.updatable === true
        && install.update?.source_id === source.id
        && entry.releases.some(release => release.version === install.update?.candidate_version));
      rows.push({
        id: JSON.stringify(['custom', source.id, entry.id]),
        sourceId: source.id,
        entryId: entry.id,
        name: entry.name ?? entry.id,
        searchTerms: [entry.id],
        ecosystem: 'custom',
        sourceName: source.id,
        version: versions.length === 1 ? versions[0] : undefined,
        ...(installed === undefined ? {} : { installed }),
        ...(updatable ? { updatable: true } : {}),
      });
    }
  }
  return rows;
}

export default function ProvidersPanel({ onOpenPanel }: WorkspacePanelProps): JSX.Element {
  const { t } = useTranslation();
  const [sources, setSources] = useState<Resource<PluginSource[]>>({ kind: 'loading' });
  const [installs, setInstalls] = useState<Resource<PluginInstall[]>>({ kind: 'loading' });
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<ProviderRow | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setSources({ kind: 'loading' });
    setInstalls({ kind: 'loading' });
    setSelected(null);
    listPluginSources(controller.signal).then(
      value => { if (active) setSources({ kind: 'ready', value }); },
      error => { if (active) setSources(failedResource(error) as Resource<PluginSource[]>); },
    );
    listPluginInstalls(controller.signal).then(
      value => { if (active) setInstalls({ kind: 'ready', value }); },
      error => { if (active) setInstalls(failedResource(error) as Resource<PluginInstall[]>); },
    );
    return () => { active = false; controller.abort(); };
  }, [reload]);

  const rows = useMemo(() => (sources.kind === 'ready'
    ? providerRows(sources.value, installs.kind === 'ready' ? installs.value : null)
    : []), [sources, installs]);

  const installedCount = rows.filter(row => row.installed === true).length;
  const updatableCount = rows.filter(row => row.installed === true && row.updatable === true).length;
  const customSources = sources.kind === 'ready'
    ? sources.value.some(source => !source.snapshot?.upstream_discovery)
    : false;

  const loading = sources.kind === 'loading' || installs.kind === 'loading';

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2>{t('提供商插件')}</h2>
          <p className="form-hint">
            {t('市场目录来自已配置插件源的快照（agent / web）；已安装与可更新状态来自 GET /api/plugins/installs。目录声明不等于已安装或可运行。')}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => setReload(value => value + 1)}>{t('刷新')}</Button>
          <Button variant="outline" size="sm" onClick={() => onOpenPanel('sources')}>{t('插件源管理')}</Button>
        </div>
      </header>

      {loading && <SkeletonList rows={4} />}

      {sources.kind === 'unavailable' && <p role="status">{t('当前部署未启用插件源接口（503）。')}</p>}
      {sources.kind === 'error' && <p role="alert">{t('插件源：{{message}}', { message: describeLoadFailure(sources.status, t) })}</p>}
      {installs.kind === 'unavailable' && (
        <p role="status">{t('安装记录接口未启用（503）：目录仍可浏览，但已安装状态保持未知。')}</p>
      )}
      {installs.kind === 'error' && (
        <p role="alert">{t('安装记录：{{message}}', { message: describeLoadFailure(installs.status, t) })}</p>
      )}

      {sources.kind === 'ready' && (
        <>
          <div className="flex flex-wrap gap-2" aria-label={t('提供商目录汇总')}>
            <Badge tone="neutral">{t('目录条目 {{count}}', { count: rows.length })}</Badge>
            <Badge tone="info">{t('已安装 {{count}}', { count: installedCount })}</Badge>
            <Badge tone="warning">{t('可更新 {{count}}', { count: updatableCount })}</Badge>
          </div>
          {rows.length === 0 ? (
            <p>{t('当前插件源快照中没有提供商（agent / web）目录条目。')}</p>
          ) : (
            <PluginProviderGallery
              rows={rows}
              initialEcosystem="all"
              hasMagpieCapability={false}
              hasCustomSources={customSources}
              onManageCustomSources={() => onOpenPanel('sources')}
              onSelect={row => setSelected(row as ProviderRow)}
            />
          )}
          {selected && (
            <section className="card" aria-label={t('所选提供商插件')}>
              <div className="card-body space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <strong>{selected.name}</strong>
                  <Badge tone="neutral">{selected.ecosystem === 'a2a' ? 'Agent2API' : t('自定义源')}</Badge>
                  {selected.installed === true && <Badge tone="info">{t('已安装')}</Badge>}
                  {selected.updatable === true && <Badge tone="warning">{t('可更新')}</Badge>}
                  {selected.installed === undefined && <Badge tone="neutral">{t('安装状态未知')}</Badge>}
                </div>
                <dl className="grid gap-1 text-sm sm:grid-cols-2">
                  <div><dt className="form-hint">{t('插件 ID')}</dt><dd><code>{selected.entryId}</code></dd></div>
                  <div><dt className="form-hint">{t('来源')}</dt><dd><code>{selected.sourceId}</code></dd></div>
                  <div><dt className="form-hint">{t('目录版本')}</dt><dd>{selected.version ?? '—'}</dd></div>
                  <div><dt className="form-hint">{t('来源分级')}</dt><dd>{selected.tier ?? '—'}</dd></div>
                </dl>
                <p className="form-hint">
                  {t('校验版本、批准安装、启用与升级在安装管理页完成；目录发现本身不授予安装或运行权限。')}
                </p>
                <a
                  className="btn btn-outline btn-sm"
                  href={`/plugin-installations?ecosystem=${encodeURIComponent(selected.ecosystem)}&source=${encodeURIComponent(selected.sourceId)}&entry=${encodeURIComponent(selected.entryId)}`}
                >
                  {t('在安装管理页打开详情')}
                </a>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
