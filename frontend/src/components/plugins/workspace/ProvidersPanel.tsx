import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button, SkeletonList } from '../../ui';
import { listPluginInstalls, listPluginSources, type PluginInstall, type PluginSource } from '../../../api/pluginCenter';
import { PluginProviderGallery, type PluginProviderGalleryRow } from '../PluginProviderGallery';
import { feedReleaseInstallable, parsePluginDiscovery } from '../PluginSourceDiscovery';
import { magpieCatalogRows, type GalleryRow } from '../pluginGalleryRows';
import MagpieCatalogDetail from '../MagpieCatalogDetail';
import { useMagpieCatalog } from '../useMagpieCatalog';
import {
  describeLoadFailure,
  failedResource,
  type Resource,
  type WorkspacePanelProps,
} from './types';

type ProviderRow = GalleryRow & { availableVersions: string[] };
type ProviderGalleryRow = PluginProviderGalleryRow & { sourceId: string; entryId: string; availableVersions: string[] };

function readDiscoveryPackages(value: unknown): Array<{ id: string; name: string; family: string; versions: string[] }> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
  const packages = (value as { packages?: unknown }).packages;
  if (!Array.isArray(packages)) return [];
  const rows: Array<{ id: string; name: string; family: string; versions: string[] }> = [];
  for (const item of packages) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || typeof row.name !== 'string' || typeof row.family !== 'string') continue;
    const versions: string[] = [];
    if (Array.isArray(row.releases)) {
      for (const release of row.releases) {
        if (typeof release !== 'object' || release === null) continue;
        const artifact = (release as { artifact?: unknown }).artifact;
        const version = typeof artifact === 'object' && artifact !== null
          ? (artifact as { version?: unknown }).version
          : undefined;
        if (typeof version === 'string' && version) versions.push(version);
        else if (typeof (release as { release_ref?: unknown }).release_ref === 'string') {
          versions.push((release as { release_ref: string }).release_ref);
        }
      }
    }
    rows.push({ id: row.id, name: row.name, family: row.family, versions: [...new Set(versions)] });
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
      const feed = parsePluginDiscovery(snapshot.upstream_discovery);
      for (const pkg of readDiscoveryPackages(snapshot.upstream_discovery)) {
        if (!isProviderFamily(pkg.family)) continue;
        const feedPackage = feed?.packages.find(item => item.id === pkg.id);
        const installableVersions = feed && feedPackage
          ? feedPackage.releases
            .filter(release => feedReleaseInstallable(feed.feed_kind, feedPackage, release))
            .flatMap(release => release.artifact ? [release.artifact.version] : [])
          : [];
        rows.push({
          id: JSON.stringify(['a2a', source.id, pkg.id]),
          sourceId: source.id,
          entryId: pkg.id,
          name: pkg.name,
          searchTerms: [pkg.id, ...pkg.versions],
          ecosystem: 'a2a',
          sourceName: source.id,
          tier,
          versions: pkg.versions,
          version: pkg.versions.length === 1 ? pkg.versions[0] : undefined,
          availableVersions: [...new Set(installableVersions)],
          // 发现目录不写可安装 entries，保持已安装状态未知（fail-closed）。
        });
      }
      continue;
    }
    for (const entry of snapshot.entries) {
      if (!isProviderFamily(entry.category)) continue;
      const versions = entry.releases.map(release => release.version);
      const availableVersions = entry.enabled
        ? entry.releases.filter(release => release.enabled).map(release => release.version)
        : [];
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
        searchTerms: [entry.id, entry.name ?? '', ...versions],
        ecosystem: 'custom',
        sourceName: source.id,
        versions,
        version: versions.length === 1 ? versions[0] : undefined,
        availableVersions,
        ...(installed === undefined ? {} : { installed }),
        ...(updatable ? { updatable: true } : {}),
      });
    }
  }
  return rows;
}

function magpieStatusText(t: (key: string, options?: Record<string, unknown>) => string, status: number | undefined): string {
  if (status === 503) return t('喜鹊插件目录暂不可用（503）。');
  return status ? t('喜鹊插件目录读取失败（HTTP {{status}}）。', { status }) : t('喜鹊插件目录读取失败。');
}

export default function ProvidersPanel({ onOpenPanel }: WorkspacePanelProps): JSX.Element {
  const { t, i18n } = useTranslation();
  const [sources, setSources] = useState<Resource<PluginSource[]>>({ kind: 'loading' });
  const [installs, setInstalls] = useState<Resource<PluginInstall[]>>({ kind: 'loading' });
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<ProviderRow | null>(null);
  const magpie = useMagpieCatalog();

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

  const magpieCatalog = magpie.resource.kind === 'ready' ? magpie.resource.catalog : null;
  const rows = useMemo(() => {
    const nativeRows = sources.kind === 'ready'
      ? providerRows(sources.value, installs.kind === 'ready' ? installs.value : null)
      : [];
    const catalogRows: ProviderRow[] = magpieCatalog
      ? magpieCatalogRows(magpieCatalog, i18n?.language).map(row => ({ ...row, availableVersions: [] }))
      : [];
    return [...nativeRows, ...catalogRows];
  }, [sources, installs, magpieCatalog, i18n?.language]);

  const installedCount = rows.filter(row => row.installed === true).length;
  const updatableCount = rows.filter(row => row.installed === true && row.updatable === true).length;
  const customSources = sources.kind === 'ready'
    ? sources.value.some(source => !source.snapshot?.upstream_discovery)
    : false;
  const hasMagpieCapability = !!magpieCatalog && (magpieCatalog.entries.length > 0 || magpieCatalog.counts.total > 0);
  const hasCatalog = sources.kind === 'ready' || magpieCatalog !== null;
  const loading = sources.kind === 'loading' || installs.kind === 'loading' || magpie.resource.kind === 'loading';

  function refreshAll(): void {
    setReload(value => value + 1);
    magpie.reload();
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2>{t('提供商插件')}</h2>
          <p className="form-hint">
            {t('市场目录来自已配置插件源的快照（agent / web）与喜鹊（Magpie）插件目录；已安装与可更新状态来自 GET /api/plugins/installs。目录声明不等于已安装或可运行。')}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={refreshAll}>{t('刷新')}</Button>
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
      {magpie.resource.kind === 'unavailable' && (
        <p role="status">{magpieStatusText(t, magpie.resource.status)}</p>
      )}
      {magpie.resource.kind === 'error' && (
        <p role="status">{magpieStatusText(t, magpie.resource.status)}</p>
      )}
      {magpieCatalog?.refreshing && (
        <p role="status">{t('正在拉取喜鹊目录…')}</p>
      )}
      {magpieCatalog && !magpieCatalog.refreshing && magpieCatalog.entries.length === 0 && (
        <p role="status">{t('喜鹊插件目录当前为空。')}</p>
      )}

      {hasCatalog && (
        <>
          <div className="flex flex-wrap gap-2" aria-label={t('提供商目录汇总')}>
            <Badge tone="neutral">{t('目录条目 {{count}}', { count: rows.length })}</Badge>
            <Badge tone="info">{t('已安装 {{count}}', { count: installedCount })}</Badge>
            <Badge tone="warning">{t('可更新 {{count}}', { count: updatableCount })}</Badge>
          </div>
          {rows.length > 0 ? (
            <PluginProviderGallery
              rows={rows as ProviderGalleryRow[]}
              initialEcosystem="all"
              hasMagpieCapability={hasMagpieCapability}
              hasCustomSources={customSources}
              onManageCustomSources={() => onOpenPanel('sources')}
              onSelect={row => setSelected(row as ProviderRow)}
              ecosystemCounts={magpieCatalog ? { magpie: magpieCatalog.counts.total } : undefined}
              tierCountsByScope={magpieCatalog ? {
                magpie: {
                  official: magpieCatalog.counts.official,
                  recommended: magpieCatalog.counts.recommended,
                  community: magpieCatalog.counts.community,
                },
              } : undefined}
            />
          ) : sources.kind === 'ready' ? (
            <p>{t('当前插件源快照中没有提供商（agent / web）目录条目。')}</p>
          ) : null}
          {selected && selected.magpie && magpieCatalog && (
            <section className="card" aria-label={t('所选提供商插件')}>
              <div className="card-body">
                <MagpieCatalogDetail
                  entry={selected.magpie}
                  catalog={magpieCatalog}
                  refreshing={magpie.refreshing}
                  refreshError={magpie.refreshError}
                  onRefresh={magpie.refresh}
                />
              </div>
            </section>
          )}
          {selected && !(selected.magpie && magpieCatalog) && (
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
                  <div>
                    <dt className="form-hint">{selected.ecosystem === 'a2a' ? t('可安装版本') : t('可校验版本')}</dt>
                    <dd>{selected.availableVersions.length ? selected.availableVersions.join(', ') : '—'}</dd>
                  </div>
                </dl>
                {selected.availableVersions.length === 0 && (
                  <p className="form-hint">
                    {selected.ecosystem === 'a2a'
                      ? t('当前目录未声明可安装版本（仅发现，不能从此目录校验或安装）。')
                      : t('目录未声明可校验版本。')}
                  </p>
                )}
                <p className="form-hint">
                  {t('校验版本、批准安装、启用与升级在安装管理页完成；目录发现本身不授予安装或运行权限。')}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <a
                    className="btn btn-primary btn-sm"
                    href={`/plugin-installations?ecosystem=${encodeURIComponent(selected.ecosystem)}&source=${encodeURIComponent(selected.sourceId)}&entry=${encodeURIComponent(selected.entryId)}`}
                  >
                    {t('校验并安装')}
                  </a>
                  <a
                    className="btn btn-outline btn-sm"
                    href={`/plugin-installations?ecosystem=${encodeURIComponent(selected.ecosystem)}&source=${encodeURIComponent(selected.sourceId)}&entry=${encodeURIComponent(selected.entryId)}`}
                  >
                    {t('在安装管理页打开详情')}
                  </a>
                </div>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
