import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Button } from '../ui';
import PluginIcon from './PluginIcon';

export type MagpieAction = 'install' | 'enable' | 'disable' | 'upgrade' | 'remove';
type Artifact = { version: string; integrity: string };
type Installation = {
  id: string; revision: number; artifact: Artifact; enabled: boolean;
  runtime: 'unknown' | 'stopped' | 'running' | 'failed';
  providerIds: readonly string[];
};
type Tier = 'official' | 'recommended' | 'community';
const tierLabels = { official: 'Magpie 官方', recommended: 'Magpie 推荐', community: 'Magpie 社区' };
type Package = {
  tier?: Tier;
  trust?: 'verified' | 'unverified';
  id: string; packageName: string; artifacts: readonly Artifact[]; installation?: Installation;
};
type Source = { id: string; label: string; packages: readonly Package[] };
type Request = {
  action: MagpieAction; sourceId: string; packageId: string; version: string; integrity: string;
  installId: string | null; revision: number | null;
};
export type MagpieInventoryContract = {
  sources: readonly Source[];
  // Exact targets only; no capability inferred from a catalog entry or package name.
  grants: readonly Request[];
  // Return only after the authoritative state has been reloaded by the adapter.
  perform?: (target: Request) => Promise<void>;
};

const labels: Record<MagpieAction, string> = {
  install: '安装', enable: '启用', disable: '禁用', upgrade: '升级', remove: '卸载',
};
const runtimeLabel: Record<Installation['runtime'], string> = {
  unknown: '尚无运行证据', stopped: '已停止', running: '正在运行', failed: '运行失败',
};

export default function MagpieInventory({ contract, entryId }: { contract?: MagpieInventoryContract; entryId?: string }) {
  const { t } = useTranslation();
  const [tier, setTier] = useState<Tier | 'all'>('all');
  const [search, setSearch] = useState('');
  const [sourceId, selectSource] = useState('');
  const [pending, confirm] = useState<Request>();
  const [busy, setBusy] = useState(false);
  const activeRequest = useRef(false);
  const [failed, setFailed] = useState(false);
  const source = contract?.sources.find(s => s.id === sourceId) ?? contract?.sources[0];
  const query = search.trim().toLowerCase();
  const packages = source?.packages.filter(pkg => (!entryId || pkg.id === entryId) && (tier === 'all' || pkg.tier === tier) &&
    (!query || [pkg.packageName, pkg.id, ...pkg.artifacts.map(artifact => artifact.version),
      ...(pkg.installation?.providerIds ?? [])].some(field => field.toLowerCase().includes(query)))) ?? [];
  const grants = contract?.perform ? contract.grants.filter(grant => {
    if (!source || grant.sourceId !== source.id || !grant.integrity) return false;
    const pkg = packages.find(item => item.id === grant.packageId);
    if (!pkg) return false;
    const installed = pkg.installation;
    if (grant.installId !== (installed?.id ?? null) || grant.revision !== (installed?.revision ?? null)) return false;
    const matches = (item: Artifact) => item.version === grant.version && item.integrity === grant.integrity;
    switch (grant.action) {
      case 'install': return !installed && pkg.artifacts.some(matches);
      case 'upgrade': return !!installed && !matches(installed.artifact) && pkg.artifacts.some(matches);
      case 'enable': return !!installed && !installed.enabled && matches(installed.artifact);
      case 'disable': return !!installed && installed.enabled && matches(installed.artifact);
      case 'remove': return !!installed && matches(installed.artifact);
    }
  }) : [];
  const confirmed = grants.find(grant => pending && grant.action === pending.action
    && grant.sourceId === pending.sourceId && grant.packageId === pending.packageId
    && grant.integrity === pending.integrity && grant.version === pending.version
    && grant.installId === pending.installId && grant.revision === pending.revision);
  const options = (pkg: Package, actions: MagpieAction[], artifact?: Artifact) => grants
    .filter(grant => grant.packageId === pkg.id && actions.includes(grant.action)
      && (!artifact || (grant.version === artifact.version && grant.integrity === artifact.integrity)))
    .map(grant => <Button key={grant.action} size="sm" variant="outline" disabled={busy}
      onClick={() => { setFailed(false); confirm(grant); }}>{t(labels[grant.action])}</Button>);
  async function apply() {
    if (!confirmed || !contract?.perform || activeRequest.current) return;
    activeRequest.current = true;
    setBusy(true);
    try {
      await contract.perform(confirmed);
      confirm(undefined);
    } catch {
      setFailed(true);
      confirm(undefined);
    } finally {
      activeRequest.current = false;
      setBusy(false);
    }
  }

  return <section aria-label={t('Magpie 软件包')}>
    <h2>{t('Magpie 软件包')}</h2>
    {!contract ? <p role="status">{t('当前部署未提供 Magpie 软件包管理。')}</p>
      : !source ? <p>{t('暂无 Magpie 插件源。')}</p> : <>
        <label>{t('插件源')} <select value={source.id} disabled={busy} onChange={event => {
          selectSource(event.target.value); setTier('all'); setSearch(''); confirm(undefined); setFailed(false);
        }}>
          {contract.sources.map(s => <option key={s.id} value={s.id}>{s.label} · {s.id}</option>)}
        </select></label>
        {source.packages.some(pkg => pkg.tier && Object.prototype.hasOwnProperty.call(tierLabels, pkg.tier)) && (
          <label>{t('Magpie 来源分级')} <select value={tier} disabled={busy}
            onChange={event => { const value = event.currentTarget.value;
              setTier(Object.prototype.hasOwnProperty.call(tierLabels, value) ? value as Tier : 'all');
              confirm(undefined); setFailed(false); }}>
            <option value="all">{t('全部')}</option>
            {Object.entries(tierLabels).map(([id, label]) => <option key={id} value={id}>{t(label)}</option>)}
          </select></label>
        )}
        <label>{t('搜索插件')} <input type="search" disabled={busy} value={search} onChange={event => {
          setSearch(event.target.value); confirm(undefined); setFailed(false);
        }} /></label>
        {!packages.length && <p role="status">{t(query || tier !== 'all' ? '没有匹配的软件包。' : '暂无软件包。')}</p>}
        {packages.map(pkg => <details key={JSON.stringify([source.id, pkg.id])} open={entryId ? true : undefined}>
          <summary><PluginIcon pluginId={pkg.id} label={pkg.packageName} size={22} />{' '}<code>{pkg.packageName}</code>{' '}
            <Badge tone="neutral">{t(pkg.installation ? '已安装' : '未安装')}</Badge></summary>
          <ul>{pkg.artifacts.map(artifact => <li key={JSON.stringify([artifact.version, artifact.integrity])}>
            <code>{artifact.version}</code>{' '}<code style={{ overflowWrap: 'anywhere' }}>{artifact.integrity}</code>{' '}
            {options(pkg, ['install', 'upgrade'], artifact)}
          </li>)}</ul>
          {pkg.installation && <div>
            <p>{t('已安装版本')} · <code>{pkg.installation.artifact.version}</code>{' '}
              <code style={{ overflowWrap: 'anywhere' }}>{pkg.installation.artifact.integrity}</code></p>
            <p>{t(pkg.installation.enabled ? '配置已启用' : '配置未启用')} · {t(runtimeLabel[pkg.installation.runtime])}</p>
            <p>{t('实际供应商 ID')} · {pkg.installation.providerIds.length
              ? pkg.installation.providerIds.map(id => <code key={id}>{id}{' '}</code>) : t('尚无供应商记录')}</p>
            {options(pkg, ['enable', 'disable', 'remove'])}
          </div>}
        </details>)}
        {pending && <div role="group" aria-label={t('确认操作')}>
          <p>{t(labels[pending.action])} · {source.packages.find(pkg => pkg.id === pending.packageId)?.packageName} · {pending.version}</p>
          <code style={{ overflowWrap: 'anywhere' }}>{pending.integrity}</code>{' '}
          {!confirmed && <p role="status">{t('操作目标已变化，请重新选择。')}</p>}
          <Button size="sm" disabled={!confirmed || busy} onClick={() => void apply()}>{t('确认操作')}</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => confirm(undefined)}>{t('取消')}</Button>
        </div>}
        {failed && <p role="alert">{t('操作结果未确认，请刷新后核对。')}</p>}
      </>}
  </section>;
}
