import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import PluginCenter from './PluginCenter';
import PluginInstallations from './PluginInstallations';
import { magpieCatalogFixture } from '../components/plugins/magpieCatalogFixture';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (value: string, values?: Record<string, unknown> | string) => {
  if (typeof values === 'string') return values;
  if (!values) return value;
  return Object.entries(values).reduce((text, [key, value]) => text.replace(`{{${key}}}`, String(value)), value);
} }) }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const digest = (value: string) => value.repeat(64);
const permissions = (requires: string[]) => ({
  requires, origins: [], helpers: [], domains: [], notify: false, captcha: false,
  additional_fields: [], roots: {}, uninspected_permission_fields: 0,
});
const release = (versionValue: string) => ({
  version: versionValue, enabled: true, prerelease: false, target: 'wasm32-unknown-unknown',
  asset_url: 'https://plugins.example.test/package.zip', size: 10, sha256: digest('c'),
  signature: { state: 'absent' },
});
const source = {
  id: 'custom', url: 'https://plugins.example.test/catalog.json', revision: 1,
  trusted_keys: [{ key_id: 'release-key', public_key: 'a'.repeat(64) }],
  snapshot: {
    revision: 1, source_revision: 1, catalog_sha256: digest('b'), fetched_at_utc_ms: 1,
    schema_version: 2, omitted_entries: 0,
    entries: [{
      id: 'fixture', name: 'Fixture', category: 'agent', enabled: true, omitted_releases: 0,
      releases: [release('1.0.0')],
    }],
  },
};
const preview = {
  source_id: 'custom', plugin_id: 'fixture', version: '1.0.0', preview_revision: 1,
  source_revision: 1, snapshot_revision: 1, catalog_sha256: digest('b'),
  package_kind: 'provider_wasm', category: 'agent', target: 'wasm32-unknown-unknown',
  archive_sha256: digest('c'), archive_bytes: 10, declared_sha256: digest('c'), declared_bytes: 10,
  module_sha256: digest('d'), module_bytes: 8, digest_state: 'matched',
  module_digest_state: 'matched_catalog', signature_state: 'unsigned',
  signature_detail: 'not_declared', verification_state: 'unsigned',
  permissions: permissions(['clock.v1']), permissions_digest: digest('e'),
  layout_findings: [], verified_at_utc_ms: 1,
};
const version = (permissionsDigest: string) => ({
  version: '1.0.0', package_kind: 'provider_wasm', category: 'agent', source_id: 'custom',
  source_revision: 1, snapshot_revision: 1, catalog_sha256: digest('b'),
  archive_sha256: digest('c'), archive_bytes: 10, module_sha256: digest('d'), module_bytes: 8,
  signature_state: 'unsigned', signature_detail: 'not_declared', verification_state: 'unsigned',
  permissions: permissions(['clock.v1']), permissions_digest: permissionsDigest,
  approval: {
    approved_by: 'admin', approved_at_utc_ms: 1, revision: 1, permissions_digest: permissionsDigest,
    archive_sha256: digest('c'), module_sha256: digest('d'), signature_state: 'unsigned',
    permission_change_confirmed: false,
  },
  installed: false, installed_at_utc_ms: null, last_activated_at_utc_ms: null,
});
const approvedInstall = {
  plugin_id: 'fixture', revision: 1, state: 'approved', active_version: null,
  versions: { '1.0.0': version(digest('e')) },
};
const enabledInstall = {
  plugin_id: 'fixture', revision: 2, state: 'enabled', active_version: '1.0.0',
  versions: { '1.0.0': { ...version(digest('e')), installed: true, installed_at_utc_ms: 2 } },
};
const auditEvent = (action: string, revision: number) => ({
  seq: revision, at_utc_ms: revision, actor_id: 'admin', action,
  plugin_id: 'fixture', version: '1.0.0', revision, detail: {},
});

function envelope(data: Record<string, unknown>) {
  return Response.json({ success: true, data });
}

function emptyMagpieCatalog() {
  return {
    schema: 1,
    source: 'magpie',
    counts: { total: 0, official: 0, recommended: 0, community: 0, installable: 0 },
    runtime: { available: false, reason: 'script_host_unavailable' },
    entries: [],
  };
}

function buttonOf(text: string): HTMLButtonElement {
  const node = screen.getByText(text).closest('button');
  if (!node) throw new Error(`Button not found: ${text}`);
  return node;
}

describe('plugin center lifecycle UI', () => {
  it.each(['active', 'obsolete', 'duplicate', 'disabled'])('matches %s startup evidence in installation management', async (kind) => {
    const failed = { id: 'fixture', version: '1.0.0', family: 'agent_wasm', state: 'failed', ready: false, error: 'bad module' };
    const retired = { ...failed, version: '0.9.0', error: 'retired module' };
    const items = kind === 'obsolete' ? [retired] : kind === 'duplicate' ? [failed, failed] : [failed, retired];
    const install = kind === 'disabled' ? { ...enabledInstall, state: 'disabled' } : enabledInstall;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      switch (String(input)) {
        case '/api/plugins/startup': return envelope({ items });
        case '/api/plugins/sources': return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [source] });
        case '/api/plugins/installs': return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [install] });
        case '/api/plugins/installs/audit': return envelope({ mode: 'plugin_center_audit', events: [] });
        case '/api/plugins/magpie/catalog': return envelope(emptyMagpieCatalog());
        default: throw Error('Unexpected request');
      }
    });
    vi.stubGlobal('fetch', fetch);
    render(<MemoryRouter initialEntries={['/plugin-installations?view=error']}><PluginInstallations /></MemoryRouter>);
    const panel = within(await screen.findByRole('region', { name: '启动异常' }));
    if (kind === 'active') {
      expect(panel.getByText(/bad module/)).toBeTruthy();
      expect(panel.getByRole('link', { name: '加载诊断' }).getAttribute('href')).toBe('/plugins?rail=error&entry=fixture&source=custom');
    } else {
      expect(panel.queryByRole('link', { name: '加载诊断' })).toBeNull();
      if (kind !== 'disabled') expect(panel.getByText(/无法确认启动异常/)).toBeTruthy();
    }
    expect(panel.queryByText(/retired module/)).toBeNull();
    expect(fetch.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('filters the shared workspace without writing or inventing Magpie installs', async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      switch (String(input)) {
        case '/api/plugins/sources': return envelope({mode:'plugin_source_configuration',install_approved:false,runtime_authorized:false,sources:[source]});
        case '/api/plugins/installs': return envelope({mode:'plugin_install_state',runner_attached:false,runtime_authorized:false,installs:[]});
        case '/api/plugins/installs/audit': return envelope({mode:'plugin_center_audit',events:[]});
        case '/api/plugins/magpie/catalog': return envelope(emptyMagpieCatalog());
        default: throw Error('Unexpected request');
      }
    });
    vi.stubGlobal('fetch',fetch);
    render(<PluginCenter autoOpen initialEcosystem="magpie" />);
    expect(await screen.findByText('喜鹊插件目录当前为空。')).toBeTruthy();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    expect(screen.queryByRole('button',{name:'保存插件源'})).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:'Agent2API'}));
    expect(await screen.findByRole('button',{name:'保存插件源'})).toBeTruthy();
    expect(screen.queryByRole('button',{name:/^Magpie$/})).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:'全部来源'}));
    expect(screen.queryByRole('button',{name:/^Magpie$/})).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  function mountHistory(paths: string[]) {
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') throw Error('Gallery history unexpectedly wrote');
      switch (String(input)) {
        case '/api/plugins/sources': return envelope({mode:'plugin_source_configuration',install_approved:false,runtime_authorized:false,sources:[source]});
        case '/api/plugins/installs': return envelope({mode:'plugin_install_state',runner_attached:false,runtime_authorized:false,installs:[]});
        case '/api/plugins/installs/audit': return envelope({mode:'plugin_center_audit',events:[]});
        case '/api/plugins/magpie/catalog': return envelope(emptyMagpieCatalog());
        default: throw Error('Unexpected request');
      }
    });
    vi.stubGlobal('fetch', fetch);
    function HistoryHarness() {
      const navigate = useNavigate();
      return <>
        <button onClick={() => navigate(-1)}>Back fixture</button>
        <button onClick={() => navigate(1)}>Forward fixture</button>
        <PluginInstallations />
      </>;
    }
    render(<MemoryRouter initialEntries={paths}><HistoryHarness /></MemoryRouter>);
    return fetch;
  }

  it('closes an incompatible local card on history navigation but retains user search and list view', async () => {
    const fetch = mountHistory(['/plugin-installations?ecosystem=a2a']);
    await screen.findByRole('button', { name: '保存插件源' });
    fireEvent.click(screen.getByRole('button', { name: /^自定义源$/ }));
    const search = screen.getByRole('searchbox', { name: '搜索提供商插件' });
    fireEvent.change(search, { target: { value: 'Fixture' } });
    fireEvent.click(screen.getByRole('button', { name: '列表视图' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Fixture$/ }));
    expect(await screen.findByRole('dialog', { name: 'Fixture' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back fixture', hidden: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('button', { name: /^Agent2API$/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Forward fixture' }));
    expect(await screen.findByRole('button', { name: /^Fixture$/ })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: '列表视图' }).getAttribute('aria-pressed')).toBe('true');
    expect(search).toHaveProperty('value', 'Fixture');
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it.each(['custom', 'magpie'])('removes broken %s link search and notice when going Back, without replacing manual input', async ecosystem => {
    const fetch = mountHistory(['/plugin-installations?ecosystem=custom', `/plugin-installations?ecosystem=${ecosystem}&source=unknown&entry=old-entry`]);
    await screen.findByText('未找到可唯一确认的插件详情。');
    const search = screen.getByRole('searchbox', { name: '搜索提供商插件' });
    expect(search).toHaveProperty('value', 'old-entry');
    fireEvent.click(screen.getByRole('button', { name: 'Back fixture' }));
    await waitFor(() => expect(screen.queryByText('未找到可唯一确认的插件详情。')).toBeNull());
    expect(search).toHaveProperty('value', '');
    expect(await screen.findByRole('button', { name: /^Fixture$/ })).toBeTruthy();
    fireEvent.change(search, { target: { value: 'Fixture' } });
    fireEvent.click(screen.getByRole('button', { name: 'Forward fixture' }));
    await screen.findByText('未找到可唯一确认的插件详情。');
    expect(search).toHaveProperty('value', 'Fixture');
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it.each([false, true])('confirms revision-bound source removal (conflict: %s)', async conflict => {
    let removed = false;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      switch (String(input)) {
        case '/api/plugins/sources': return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: removed ? [] : [source] });
        case '/api/plugins/installs': return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [] });
        case '/api/plugins/installs/audit': return envelope({ mode: 'plugin_center_audit', events: [] });
        case '/api/plugins/magpie/catalog': return envelope(emptyMagpieCatalog());
        case '/api/plugins/sources/custom':
          expect(init?.method).toBe('DELETE');
          expect(JSON.parse(String(init?.body))).toEqual({ expected_revision: 1 });
          if (conflict) return Response.json({ success: false }, { status: 409 });
          removed = true;
          return envelope({ mode: 'plugin_source_configuration', removed: true, install_approved: false, runtime_authorized: false, source: { ...source, snapshot: null } });
        default: throw Error('Unexpected request');
      }
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter autoOpen />);
    const trigger = await screen.findByRole('button', { name: '移除插件源' });
    fireEvent.click(trigger);
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    expect(fetch.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认移除插件源' }));
    if (conflict) {
      expect(await screen.findByText(/无法移除此源/)).toBeTruthy();
      expect(screen.getByRole('button', { name: '移除插件源' })).toBeTruthy();
    } else {
      expect(await screen.findByText('已移除插件源。')).toBeTruthy();
      expect(screen.queryByRole('button', { name: '移除插件源' })).toBeNull();
    }
    expect(fetch.mock.calls.filter(([, init]) => init?.method !== 'GET')).toHaveLength(1);
  });

  it('lists newly discovered upstream releases after explicit server refresh, and offers verification only for listed feed packages', async () => {
    const future = {id:'previously-unknown-provider',name:'Future Provider',family:'agent',enabled:true,require_signed:true,status:'listed_only',
      releases:[{release_ref:'vendor-tag-without-guessed-version',prerelease:false,artifact:{version:'2.3.4',target:'wasm32-unknown-unknown',size:203,sha256:digest('f')}}]};
    const old={...future,id:'known-upstream',name:'Known Provider',status:'unsupported_protocol',releases:[{release_ref:'unsupported',prerelease:false}]};
    let packages=[old];
    const discovery=()=>({...source,id:'official',url:'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json',snapshot:{
      ...source.snapshot,entries:[],upstream_discovery:{feed_kind:'official',packages,reported_revision:2}}});
    const fetch=vi.fn(async (input:RequestInfo|URL,init?:RequestInit)=>{
      switch(String(input)){
        case '/api/plugins/sources': return envelope({mode:'plugin_source_configuration',install_approved:false,runtime_authorized:false,sources:[discovery(),source]});
        case '/api/plugins/sources/official/refresh': {
          expect(init?.method).toBe('POST');packages=[old,future];
          return envelope({mode:'plugin_source_catalog_snapshot',install_approved:false,runtime_authorized:false,source:discovery()});
        }
        case '/api/plugins/installs': return envelope({mode:'plugin_install_state',runner_attached:false,runtime_authorized:false,installs:[]});
        case '/api/plugins/installs/audit': return envelope({mode:'plugin_center_audit',events:[]});
        case '/api/plugins/magpie/catalog': return envelope(emptyMagpieCatalog());
        default: throw Error('Unexpected request');
      }
    });
    vi.stubGlobal('fetch',fetch);
    render(<PluginCenter/>);
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(buttonOf('打开插件中心'));
    const sourceCatalog = within(await screen.findByRole('region', { name: /^目录条目 · official$/ }));
    await sourceCatalog.findByText('Known Provider');
    expect(screen.getByText('暂不支持此协议')).toBeTruthy();
    expect(sourceCatalog.queryByText('Future Provider')).toBeNull();
    expect(screen.queryByText('校验版本')).toBeNull();
    fireEvent.click(screen.getAllByRole('button',{name:'刷新目录'})[0]);
    expect(await sourceCatalog.findByText('Future Provider')).toBeTruthy();
    expect(screen.getByText('A2A 官方目录')).toBeTruthy();
    expect(screen.getByText(/目录声明的原包/)).toBeTruthy();
    expect(screen.queryByText('批准安装此版本')).toBeNull();
    expect(sourceCatalog.getByRole('button',{name:'校验版本'})).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox',{name:'筛选上游插件'}),{target:{value:'known-upstream'}});
    expect(sourceCatalog.queryByText('Future Provider')).toBeNull();
    expect(sourceCatalog.getByText('Known Provider')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button',{name:'查看目录'})[1]);
    expect(buttonOf('校验版本').disabled).toBe(false);
    expect(fetch.mock.calls.filter(([,opts])=>opts?.method==='POST').map(([url])=>url)).toEqual(['/api/plugins/sources/official/refresh']);
  });

  it('opens the exact scheduled package for an installation link without approving it', async () => {
    const taskSource = { ...source, snapshot: { ...source.snapshot, entries: [
      { id: 'watch', name: 'Scheduled Watch', category: 'scheduled_task', enabled: true, omitted_releases: 0,
        releases: [release('2.4.7')] },
    ] } };
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      switch (String(input)) {
        case '/api/plugins/sources': return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [taskSource] });
        case '/api/plugins/installs': return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [] });
        case '/api/plugins/installs/audit': return envelope({ mode: 'plugin_center_audit', events: [] });
        case '/api/plugins/magpie/catalog': return envelope(emptyMagpieCatalog());
        default: throw Error('Unexpected request');
      }
    });
    vi.stubGlobal('fetch', fetch);
    render(<MemoryRouter><PluginCenter autoOpen section="scheduled" initialGroup="scheduled_task" detailSource="custom" detailEntry="watch" /></MemoryRouter>);
    const modal = await screen.findByRole('dialog');
    expect(modal.textContent).toContain('Scheduled Watch');
    expect(modal.textContent).toContain('2.4.7');
    expect(fetch.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('finds exact catalog versions by type and keeps installed records separate without writing', async () => {
    const mixed = { ...source, snapshot: { ...source.snapshot, entries: [
      ...source.snapshot.entries,
      { id: 'watch', name: 'Scheduled Watch', category: 'scheduled_task', enabled: true, omitted_releases: 0,
        releases: [release('2.4.7')] },
      { id: 'future', name: 'Future Family', category: 'future_family', enabled: true, omitted_releases: 0,
        releases: [release('3.1.0')] },
    ] } };
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      switch (String(input)) {
        case '/api/plugins/sources': return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [mixed] });
        case '/api/plugins/installs': return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [approvedInstall] });
        case '/api/plugins/installs/audit': return envelope({ mode: 'plugin_center_audit', events: [] });
        case '/api/plugins/magpie/catalog': return envelope(emptyMagpieCatalog());
        default: throw Error('Unexpected request');
      }
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter autoOpen />);
    const catalog = await screen.findByRole('region', { name: '目录条目 · custom' });
    const installations = screen.getByRole('region', { name: '已安装插件与版本' });
    const type = within(catalog).getByLabelText('筛选插件类型');
    fireEvent.change(type, { target: { value: 'scheduled_task' } });
    expect(within(catalog).getByText(/Scheduled Watch/)).toBeTruthy();
    expect(within(catalog).queryByText(/Future Family/)).toBeNull();
    fireEvent.change(within(catalog).getByRole('searchbox'), { target: { value: '1.0.0' } });
    expect(within(catalog).getByText('没有匹配的目录插件。')).toBeTruthy();
    fireEvent.change(type, { target: { value: 'all' } });
    expect(within(catalog).getByText(/Fixture/)).toBeTruthy();
    fireEvent.change(within(catalog).getByRole('searchbox'), { target: { value: '' } });
    fireEvent.change(type, { target: { value: 'other' } });
    expect(within(catalog).getByText(/Future Family/)).toBeTruthy();
    expect((within(catalog).getByText('校验版本').closest('button') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(installations).getByRole('searchbox'), { target: { value: '2.4.7' } });
    expect(within(installations).getByText('没有匹配的安装记录。')).toBeTruthy();
    fireEvent.change(within(installations).getByRole('searchbox'), { target: { value: 'custom' } });
    expect(within(installations).getByText('未安装')).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['matching archive', {}, '已安装，配置已启用'],
    ['another source', { source_id: 'other' }, '没有与此来源和归档匹配的记录'],
    ['repacked archive', { archive_sha256: digest('f') }, '没有与此来源和归档匹配的记录'],
    ['different declared size', { archive_bytes: 27 }, '没有与此来源和归档匹配的记录'],
  ] as const)('reads version details without mutations: %s', async (_label, change, expected) => {
    const base = enabledInstall.versions['1.0.0'];
    const install = { ...enabledInstall, versions: { '1.0.0': { ...base, ...change } } };
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      switch (String(input)) {
        case '/api/plugins/sources': return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [source] });
        case '/api/plugins/installs': return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [install] });
        case '/api/plugins/installs/audit': return envelope({ mode: 'plugin_center_audit', events: [] });
        case '/api/plugins/magpie/catalog': return envelope(emptyMagpieCatalog());
        default: throw Error('Unexpected request');
      }
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter autoOpen />);
    const catalog = await screen.findByRole('region', { name: '目录条目 · custom' });
    fireEvent.click(within(catalog).getByText('版本详情'));
    expect(within(catalog).getByText(expected)).toBeTruthy();
    expect(within(catalog).getByText('目录和安装记录不能证明插件正在运行。')).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('keeps unfamiliar catalog families visible without offering execution or verification', async () => {
    const unknown = { ...source.snapshot.entries[0], id: 'community-package', category: 'community_provider' };
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      switch (String(input)) {
        case '/api/plugins/sources': return envelope({ mode: 'plugin_source_configuration', install_approved: false,
          runtime_authorized: false, sources: [{ ...source, snapshot: { ...source.snapshot, entries: [unknown, ...source.snapshot.entries] } }] });
        case '/api/plugins/installs': return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [] });
        case '/api/plugins/installs/audit': return envelope({ mode: 'plugin_center_audit', events: [] });
        case '/api/plugins/magpie/catalog': return envelope(emptyMagpieCatalog());
        default: throw Error('Unexpected request');
      }
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter />);
    expect(screen.getByText('查看喜鹊插件证据').getAttribute('href')).toBe('/plugin-compatibility?ecosystem=magpie');
    fireEvent.click(buttonOf('打开插件中心'));
    await screen.findByText('community-package');
    const buttons = screen.getAllByText('校验版本').map(node => node.closest('button'));
    expect(buttons.map(button => button?.disabled)).toEqual([true, false]);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('separates verification preview, explicit approval and enable actions', async () => {
    let installs: unknown[] = [];
    const events: unknown[] = [];
    const calls: { url: string; method: string; body?: unknown }[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url === '/api/plugins/sources') return envelope({
        mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [source],
      });
      if (url === '/api/plugins/installs') return envelope({
        mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs,
      });
      if (url === '/api/plugins/installs/audit') return envelope({ mode: 'plugin_center_audit', events });
      if (url === '/api/plugins/magpie/catalog') return envelope(emptyMagpieCatalog());
      if (url === '/api/plugins/sources/custom/verify') return envelope({
        mode: 'package_verification_preview', install_approved: false, runtime_authorized: false, preview,
      });
      if (url === '/api/plugins/installs/fixture/approve') {
        installs = [approvedInstall];
        events.unshift(auditEvent('install_approved', 1));
        return envelope({
          mode: 'plugin_install_approval', install_approved: true, enabled: false,
          runner_attached: false, runtime_authorized: false, install: approvedInstall,
        });
      }
      if (url === '/api/plugins/installs/fixture/enable') {
        installs = [enabledInstall];
        events.unshift(auditEvent('install_enabled', 2));
        return envelope({
          mode: 'plugin_install_lifecycle', runner_attached: false, runtime_authorized: false, install: enabledInstall,
        });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter />);
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('打开插件中心'));
    await screen.findByRole('region', { name: '目录条目 · custom' });
    expect(screen.getByText('fixture')).toBeTruthy();
    expect(screen.queryByText('批准安装此版本')).toBeNull();

    fireEvent.click(buttonOf('校验版本'));
    await screen.findByRole('region', { name: '校验结果' });
    expect(screen.getByText('未签名（需显式确认）')).toBeTruthy();
    expect(screen.getByText('摘要匹配')).toBeTruthy();
    expect(screen.getByText('模块摘要匹配目录')).toBeTruthy();
    expect(buttonOf('批准安装此版本').disabled).toBe(true);
    expect(screen.queryByText('启用此版本')).toBeNull();
    const verifyCall = calls.find(call => call.url === '/api/plugins/sources/custom/verify');
    expect(verifyCall?.body).toEqual({
      plugin_id: 'fixture', version: '1.0.0', expected_source_revision: 1, expected_snapshot_revision: 1,
    });

    fireEvent.click(screen.getByLabelText('我确认安装未签名的插件包'));
    expect(buttonOf('批准安装此版本').disabled).toBe(false);
    fireEvent.click(buttonOf('批准安装此版本'));
    await screen.findByText('已批准安装（尚未启用）。');
    expect(calls.find(call => call.url === '/api/plugins/installs/fixture/approve')?.body).toEqual({
      source_id: 'custom', version: '1.0.0', expected_install_revision: 0,
      expected_preview_revision: 1, acknowledge_unsigned: true, confirm_permission_change: false,
    });
    await screen.findByText('启用此版本');
    expect(screen.getByText('已批准')).toBeTruthy();

    fireEvent.click(buttonOf('启用此版本'));
    await screen.findByText('配置已启用');
    expect(calls.find(call => call.url === '/api/plugins/installs/fixture/enable')?.body).toEqual({
      expected_revision: 1, version: '1.0.0',
    });
    expect(screen.getByText('禁用插件')).toBeTruthy();
    expect(screen.getByText('卸载插件')).toBeTruthy();
    expect(screen.getByText('install_enabled')).toBeTruthy();
  });

  it('requires explicit confirmation before approving a permission change', async () => {
    const v2Version = { ...version(digest('f')), version: '1.0.1' };
    const active = {
      plugin_id: 'fixture', revision: 2, state: 'enabled', active_version: '1.0.0',
      versions: { '1.0.0': { ...version(digest('e')), installed: true } },
    };
    const nextPreview = {
      ...preview, version: '1.0.1', preview_revision: 1,
      permissions: permissions(['http.v1']), permissions_digest: digest('f'),
    };
    const updated = {
      plugin_id: 'fixture', revision: 3, state: 'enabled', active_version: '1.0.0',
      versions: { '1.0.0': active.versions['1.0.0'], '1.0.1': v2Version },
    };
    let installs: unknown[] = [active];
    const sourceV2 = {
      ...source,
      snapshot: {
        ...source.snapshot,
        entries: [{ ...source.snapshot.entries[0], releases: [...source.snapshot.entries[0].releases, release('1.0.1')] }],
      },
    };
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/plugins/sources') return envelope({
        mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [sourceV2],
      });
      if (url === '/api/plugins/installs') return envelope({
        mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs,
      });
      if (url === '/api/plugins/installs/audit') return envelope({ mode: 'plugin_center_audit', events: [] });
      if (url === '/api/plugins/magpie/catalog') return envelope(emptyMagpieCatalog());
      if (url === '/api/plugins/sources/custom/verify') return envelope({
        mode: 'package_verification_preview', install_approved: false, runtime_authorized: false, preview: nextPreview,
      });
      if (url === '/api/plugins/installs/fixture/approve' && method === 'POST') {
        installs = [updated];
        return envelope({
          mode: 'plugin_install_approval', install_approved: true, enabled: true,
          runner_attached: false, runtime_authorized: false, install: updated,
        });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter />);
    fireEvent.click(screen.getByText('打开插件中心'));
    await screen.findByText('1.0.1');
    fireEvent.click(screen.getAllByText('校验版本')[1]);
    await screen.findByRole('region', { name: '校验结果' });
    expect(screen.getByText('权限较此版本发生变化，需要重新批准：1.0.0')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('我确认安装未签名的插件包'));
    expect(buttonOf('批准安装此版本').disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('权限较此版本发生变化，需要重新批准：1.0.0'));
    expect(buttonOf('批准安装此版本').disabled).toBe(false);
    fireEvent.click(buttonOf('批准安装此版本'));
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/approve'))).toBe(true));
    const approveCall = fetch.mock.calls.find(([url]) => String(url).endsWith('/approve'))!;
    expect(JSON.parse(String(approveCall[1]?.body))).toEqual({
      source_id: 'custom', version: '1.0.1', expected_install_revision: 2,
      expected_preview_revision: 1, acknowledge_unsigned: true, confirm_permission_change: true,
    });
    await screen.findByText('升级到此版本');
  });

  it('runs installed lifecycle actions inside the gallery detail modal', async () => {
    const releaseOf = (versionValue: string) => ({ ...release(versionValue) });
    const sourceTwo = {
      ...source,
      snapshot: {
        ...source.snapshot,
        entries: [{ ...source.snapshot.entries[0], releases: [releaseOf('1.0.0'), releaseOf('1.0.1')] }],
      },
    };
    const versionOf = (versionValue: string, installed: boolean, activated: number | null) => ({
      ...version(digest('e')),
      version: versionValue,
      installed,
      installed_at_utc_ms: installed ? 100 : null,
      last_activated_at_utc_ms: activated,
    });
    let install: Record<string, unknown> = {
      plugin_id: 'fixture', revision: 2, state: 'enabled', active_version: '1.0.0',
      versions: {
        '1.0.0': versionOf('1.0.0', true, 100),
        '1.0.1': versionOf('1.0.1', false, null),
      },
    };
    const lifecycle = (next: Record<string, unknown>) => {
      install = next;
      return envelope({ mode: 'plugin_install_lifecycle', runner_attached: false, runtime_authorized: false, install: next });
    };
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/plugins/sources') return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [sourceTwo] });
      if (url === '/api/plugins/installs') return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [install] });
      if (url === '/api/plugins/installs/audit') return envelope({ mode: 'plugin_center_audit', events: [] });
      if (url === '/api/plugins/installs/fixture/impact' && method === 'GET') {
        return envelope({
          plugin_id: 'fixture',
          accounts: { total: 2, eligible: 1, ids: ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'] },
          public_aliases: ['gpt-public'],
          routes: [{ channel_id: 'ch-1', name: '主渠道', account_count: 2 }],
        });
      }
      if (url === '/api/plugins/magpie/catalog') return envelope(emptyMagpieCatalog());
      if (url === '/api/plugins/installs/fixture/upgrade' && method === 'POST') {
        expect(JSON.parse(String(init?.body))).toEqual({ expected_revision: 2, version: '1.0.1' });
        return lifecycle({
          plugin_id: 'fixture', revision: 3, state: 'enabled', active_version: '1.0.1',
          versions: {
            '1.0.0': versionOf('1.0.0', true, 100),
            '1.0.1': versionOf('1.0.1', true, 200),
          },
        });
      }
      if (url === '/api/plugins/installs/fixture/rollback' && method === 'POST') {
        expect(JSON.parse(String(init?.body))).toEqual({ expected_revision: 3, version: '1.0.0' });
        return lifecycle({
          plugin_id: 'fixture', revision: 4, state: 'enabled', active_version: '1.0.0',
          versions: {
            '1.0.0': versionOf('1.0.0', true, 300),
            '1.0.1': versionOf('1.0.1', true, 200),
          },
        });
      }
      if (url === '/api/plugins/installs/fixture/disable' && method === 'POST') {
        expect(JSON.parse(String(init?.body))).toEqual({ expected_revision: 4 });
        return lifecycle({
          plugin_id: 'fixture', revision: 5, state: 'disabled', active_version: '1.0.0',
          versions: {
            '1.0.0': versionOf('1.0.0', true, 300),
            '1.0.1': versionOf('1.0.1', true, 200),
          },
        });
      }
      if (url === '/api/plugins/installs/fixture/uninstall' && method === 'POST') {
        expect(JSON.parse(String(init?.body))).toEqual({ expected_revision: 5 });
        return lifecycle({ plugin_id: 'fixture', revision: 6, state: 'uninstalled', active_version: null, versions: {} });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Fixture' }));
    const dialog = await screen.findByRole('dialog');
    const installed = within(dialog).getByRole('region', { name: '已安装状态' });
    expect(within(installed).getByText('配置已启用')).toBeTruthy();
    expect(within(installed).getByText('当前启用版本：1.0.0')).toBeTruthy();
    expect(within(installed).getByText('升级到此版本')).toBeTruthy();
    expect(within(installed).getByText('禁用插件')).toBeTruthy();
    expect(within(installed).getByText('卸载插件')).toBeTruthy();

    fireEvent.click(within(installed).getByText('升级到此版本'));
    await within(dialog).findByText('已更新插件状态。');
    await waitFor(() => expect(within(installed).getByText('当前启用版本：1.0.1')).toBeTruthy());
    expect(within(installed).getByText('回滚到此版本')).toBeTruthy();

    fireEvent.click(within(installed).getByText('回滚到此版本'));
    expect(screen.getByText('将把 fixture 的活动版本回滚到 1.0.0。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认回滚' }));
    await waitFor(() => expect(within(installed).getByText('当前启用版本：1.0.0')).toBeTruthy());

    fireEvent.click(within(installed).getByText('禁用插件'));
    expect(screen.getByText('将停用该插件；不影响原生请求和其他插件。请先核对受影响账号与路由：')).toBeTruthy();
    const disableImpact = await screen.findByRole('region', { name: '停用与卸载影响' });
    await waitFor(() => expect(disableImpact.textContent).toContain('绑定账号 2 个（当前可调度 1 个）'));
    expect(disableImpact.textContent).toContain('公开别名：gpt-public');
    expect(disableImpact.textContent).toContain('相关路由：主渠道（2 个账号）');
    fireEvent.click(screen.getByRole('button', { name: '确认停用' }));
    await waitFor(() => expect(within(installed).getByText('已禁用')).toBeTruthy());

    fireEvent.click(within(installed).getByText('卸载插件'));
    expect(screen.getByText('将卸载该插件并清除其已批准版本；不影响原生请求和其他插件。')).toBeTruthy();
    const uninstallImpact = await screen.findByRole('region', { name: '停用与卸载影响' });
    await waitFor(() => expect(uninstallImpact.textContent).toContain('绑定账号 2 个（当前可调度 1 个）'));
    fireEvent.click(screen.getByRole('button', { name: '确认卸载' }));
    await waitFor(() => expect(within(installed).getByText('此插件已卸载。')).toBeTruthy());
  });

  it('shows source metadata and an honest empty install state in the detail modal', async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      switch (String(input)) {
        case '/api/plugins/sources': return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [source] });
        case '/api/plugins/installs': return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [] });
        case '/api/plugins/installs/audit': return envelope({ mode: 'plugin_center_audit', events: [] });
        case '/api/plugins/magpie/catalog': return envelope(emptyMagpieCatalog());
        default: throw Error('Unexpected request');
      }
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Fixture' }));
    const dialog = await screen.findByRole('dialog');
    const meta = within(dialog).getByRole('region', { name: '来源信息' });
    expect(within(meta).getByText('https://plugins.example.test/catalog.json')).toBeTruthy();
    expect(within(meta).getByText('release-key')).toBeTruthy();
    expect(within(meta).getByText(digest('b'))).toBeTruthy();
    const installed = within(dialog).getByRole('region', { name: '已安装状态' });
    expect(within(installed).getByRole('status').textContent).toContain('尚未批准安装此插件。');
  });

  it('reports permission and conflict failures inside the detail modal and refreshes after conflict', async () => {
    const baseInstall = {
      ...enabledInstall,
      versions: {
        ...enabledInstall.versions,
        '1.0.1': { ...version(digest('e')), version: '1.0.1', installed: false, installed_at_utc_ms: null, last_activated_at_utc_ms: null },
      },
    };
    let installsGetCount = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/plugins/sources') return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [source] });
      if (url === '/api/plugins/installs') {
        installsGetCount += 1;
        return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [baseInstall] });
      }
      if (url === '/api/plugins/installs/audit') return envelope({ mode: 'plugin_center_audit', events: [] });
      if (url === '/api/plugins/installs/fixture/impact' && method === 'GET') {
        return envelope({ plugin_id: 'fixture', accounts: { total: 0, eligible: 0, ids: [] }, public_aliases: [], routes: [] });
      }
      if (url === '/api/plugins/magpie/catalog') return envelope(emptyMagpieCatalog());
      if (url === '/api/plugins/installs/fixture/upgrade' && method === 'POST') {
        return Response.json({ success: false }, { status: 403 });
      }
      if (url === '/api/plugins/installs/fixture/disable' && method === 'POST') {
        return Response.json({ success: false }, { status: 409 });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Fixture' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '升级到此版本' }));
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe('权限不足，只有管理员可以管理插件。'));
    expect(installsGetCount).toBe(1);
    fireEvent.click(within(dialog).getByRole('button', { name: '禁用插件' }));
    fireEvent.click(screen.getByRole('button', { name: '确认停用' }));
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe('修订号或预览已变化，或需要重新确认权限变更。'));
    expect(installsGetCount).toBe(2);
  });

  it('keeps disable possible when the read-only impact preview is unavailable', async () => {
    let installs = [enabledInstall];
    const posts: string[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/plugins/sources') return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [source] });
      if (url === '/api/plugins/installs') return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs });
      if (url === '/api/plugins/installs/audit') return envelope({ mode: 'plugin_center_audit', events: [] });
      if (url === '/api/plugins/magpie/catalog') return envelope(emptyMagpieCatalog());
      if (url === '/api/plugins/installs/fixture/impact' && method === 'GET') {
        return Response.json({ success: false }, { status: 503 });
      }
      if (url === '/api/plugins/installs/fixture/disable' && method === 'POST') {
        posts.push(url);
        installs = [{ ...enabledInstall, revision: 3, state: 'disabled' }];
        return envelope({ mode: 'plugin_install_lifecycle', runner_attached: false, runtime_authorized: false, install: installs[0] });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Fixture' }));
    const dialog = await screen.findByRole('dialog');
    const installed = within(dialog).getByRole('region', { name: '已安装状态' });
    fireEvent.click(within(installed).getByRole('button', { name: '禁用插件' }));
    const impact = await screen.findByRole('region', { name: '停用与卸载影响' });
    await waitFor(() => expect(impact.textContent).toContain('无法读取影响面；仍可继续操作，请先核对账号与路由。'));
    const confirm = screen.getByRole('button', { name: '确认停用' });
    expect(confirm.hasAttribute('disabled')).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(within(installed).getByText('已禁用')).toBeTruthy());
    expect(posts).toEqual(['/api/plugins/installs/fixture/disable']);
  });

  it.each(['failed', 'stale', 'missing'])('keeps the acknowledged disable after a %s refresh', async mode => {
    let disableDone = false;
    let installs = [enabledInstall];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/plugins/sources') return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [source] });
      if (url === '/api/plugins/installs') {
        if (disableDone && mode === 'failed') return Response.json({ success: false }, { status: 503 });
        return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: disableDone ? (mode === 'stale' ? [enabledInstall] : []) : installs });
      }
      if (url === '/api/plugins/installs/audit') return envelope({ mode: 'plugin_center_audit', events: [] });
      if (url === '/api/plugins/magpie/catalog') return envelope(emptyMagpieCatalog());
      if (url === '/api/plugins/installs/fixture/impact' && method === 'GET') {
        return envelope({ plugin_id: 'fixture', accounts: { total: 0, eligible: 0, ids: [] }, public_aliases: [], routes: [] });
      }
      if (url === '/api/plugins/installs/fixture/disable' && method === 'POST') {
        disableDone = true;
        installs = [{ ...enabledInstall, revision: 3, state: 'disabled' }];
        return envelope({ mode: 'plugin_install_lifecycle', runner_attached: false, runtime_authorized: false, install: installs[0] });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Fixture' }));
    const dialog = await screen.findByRole('dialog');
    const installed = within(dialog).getByRole('region', { name: '已安装状态' });
    fireEvent.click(within(installed).getByRole('button', { name: '禁用插件' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认停用' }));
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe('插件操作已完成，但列表刷新失败，请重新加载。'));
    expect(within(dialog).getByText('已更新插件状态。')).toBeTruthy();
    expect(within(installed).getByText('已禁用')).toBeTruthy();
  });

  it('lists actual batch targets in order, confirms before writing and reports per-plugin results', async () => {
    const versionOf = (versionValue: string, installed: boolean, activated: number | null) => ({
      ...version(digest('e')),
      version: versionValue,
      installed,
      installed_at_utc_ms: installed ? 100 : null,
      last_activated_at_utc_ms: activated,
    });
    let installs = [
      {
        plugin_id: 'alpha', revision: 2, state: 'enabled', active_version: '2.0.0',
        versions: {
          '1.0.0': versionOf('1.0.0', true, 10),
          '2.0.0': versionOf('2.0.0', true, 20),
        },
      },
      {
        plugin_id: 'beta', revision: 2, state: 'enabled', active_version: '1.0.0',
        versions: { '1.0.0': versionOf('1.0.0', true, 5) },
      },
      {
        plugin_id: 'gamma', revision: 1, state: 'approved', active_version: null,
        versions: {
          '1.0.0': versionOf('1.0.0', false, null),
          '1.0.1': versionOf('1.0.1', false, null),
        },
      },
      {
        plugin_id: 'delta', revision: 2, state: 'disabled', active_version: '1.0.0',
        versions: { '1.0.0': versionOf('1.0.0', true, 5) },
      },
    ];
    const posts: { url: string; body: unknown }[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/plugins/sources') return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [source] });
      if (url === '/api/plugins/installs') return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs });
      if (url === '/api/plugins/installs/audit') return envelope({ mode: 'plugin_center_audit', events: [] });
      if (url === '/api/plugins/magpie/catalog') return envelope(emptyMagpieCatalog());
      const impact = url.match(/^\/api\/plugins\/installs\/([^/]+)\/impact$/);
      if (impact && method === 'GET') {
        return envelope({ plugin_id: impact[1], accounts: { total: 0, eligible: 0, ids: [] }, public_aliases: [], routes: [] });
      }
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body));
        posts.push({ url, body });
        if (url === '/api/plugins/installs/alpha/disable') {
          installs = installs.map(item => item.plugin_id === 'alpha' ? { ...item, state: 'disabled', revision: 3 } : item);
          return envelope({ mode: 'plugin_install_lifecycle', runner_attached: false, runtime_authorized: false, install: installs[0] });
        }
        if (url === '/api/plugins/installs/beta/disable') {
          return Response.json({ success: false }, { status: 409 });
        }
        throw new Error(`Unexpected POST ${url}`);
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter autoOpen />);
    await screen.findByRole('region', { name: '已安装插件与版本' });
    const batch = await screen.findByRole('region', { name: '批量管理' });
    expect(within(batch).getByRole('button', { name: '批量启用' }).hasAttribute('disabled')).toBe(true);

    fireEvent.click(screen.getByLabelText('选择插件 alpha'));
    fireEvent.click(screen.getByLabelText('选择插件 beta'));
    expect(within(batch).getByRole('status').textContent).toContain('已选 2 个插件');
    fireEvent.click(within(batch).getByRole('button', { name: '批量停用' }));
    expect(screen.getByText('将按以下顺序逐个执行 2 个插件操作：')).toBeTruthy();
    const confirmDialog = screen.getByRole('dialog');
    const confirmItems = within(confirmDialog.querySelector('ol') as HTMLElement).getAllByRole('listitem').map(item => item.textContent);
    expect(confirmItems[0]).toContain('alpha');
    expect(confirmItems[0]).toContain('停用');
    expect(confirmItems[1]).toContain('beta');
    expect(confirmItems[1]).toContain('停用');
    expect(posts).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '确认批量停用' }));
    await screen.findByText('已批量完成 2 个插件操作：成功 1 个，失败 1 个。');
    expect(posts.map(post => post.url)).toEqual([
      '/api/plugins/installs/alpha/disable',
      '/api/plugins/installs/beta/disable',
    ]);
    expect(posts[0].body).toEqual({ expected_revision: 2 });
    const report = screen.getByRole('status', { name: '批量操作结果' });
    expect(report.textContent).toContain('alpha');
    expect(report.textContent).toContain('成功');
    expect(report.textContent).toContain('失败（修订号冲突）');

    fireEvent.click(screen.getByLabelText('选择插件 delta'));
    fireEvent.click(screen.getByLabelText('选择插件 gamma'));
    fireEvent.click(within(batch).getByRole('button', { name: '批量启用' }));
    const enableItems = within(within(screen.getByRole('dialog')).getByRole('list')).getAllByRole('listitem').map(item => item.textContent);
    expect(enableItems[0]).toContain('gamma');
    expect(enableItems[0]).toContain('1.0.1');
    expect(enableItems[1]).toContain('delta');
    expect(enableItems[1]).toContain('1.0.0');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    fireEvent.click(screen.getByLabelText('选择插件 delta'));
    fireEvent.click(screen.getByLabelText('选择插件 gamma'));
    fireEvent.click(screen.getByLabelText('选择插件 alpha'));
    fireEvent.click(within(batch).getByRole('button', { name: '批量回滚' }));
    const rollbackItem = within(within(screen.getByRole('dialog')).getByRole('list')).getByRole('listitem').textContent;
    expect(rollbackItem).toContain('alpha');
    expect(rollbackItem).toContain('1.0.0');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    fireEvent.click(within(batch).getByRole('button', { name: '批量卸载' }));
    expect(screen.getByText('卸载将清除已批准版本；不影响原生请求和其他插件。')).toBeTruthy();
    expect(screen.getByRole('region', { name: '停用与卸载影响' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '确认批量卸载' })).toBeTruthy();
  });
});

describe('A2A feed installation and source format', () => {
  const feedArtifact = { version: '1.0.0', target: 'wasm32-unknown-unknown', sha256: digest('c'), size: 10 };
  const feedSource = (overrides: Record<string, unknown> = {}) => ({
    id: 'official', url: 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json', revision: 1,
    trusted_keys: [], signature_format: 'detached_zip_sha256',
    snapshot: {
      revision: 1, source_revision: 1, catalog_sha256: digest('b'), fetched_at_utc_ms: 1,
      schema_version: 1, entries: [], omitted_entries: 0,
      upstream_discovery: {
        feed_kind: 'official', reported_revision: 7,
        packages: [{
          id: 'fixture', name: 'Fixture', family: 'agent', enabled: true, status: 'listed_only',
          releases: [{ release_ref: 'v1.0.0', prerelease: false, artifact: feedArtifact }],
        }],
      },
    },
    ...overrides,
  });
  const feedPreview = {
    ...preview, source_id: 'official', feed_candidate: true,
    signature_state: 'unsigned', signature_detail: 'feed_digest_only',
    module_digest_state: 'computed_binding', verification_state: 'unsigned',
  };
  const feedVersion = (installed: boolean) => ({
    ...version(digest('e')), source_id: 'official', installed,
    installed_at_utc_ms: installed ? 2 : null, last_activated_at_utc_ms: installed ? 2 : null,
  });
  const feedApproved = {
    plugin_id: 'fixture', revision: 1, state: 'approved', active_version: null,
    runner_attached: false, runtime_authorized: false,
    versions: { '1.0.0': feedVersion(false) },
  };
  const feedEnabled = {
    plugin_id: 'fixture', revision: 2, state: 'enabled', active_version: '1.0.0',
    runner_attached: false, runtime_authorized: false,
    versions: { '1.0.0': feedVersion(true) },
  };

  it('verifies, approves with unsigned acknowledgement and enables a feed package from the gallery detail', async () => {
    let installs: unknown[] = [];
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url === '/api/plugins/sources') return envelope({
        mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [feedSource()],
      });
      if (url === '/api/plugins/installs') return envelope({
        mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs,
      });
      if (url === '/api/plugins/installs/audit') return envelope({ mode: 'plugin_center_audit', events: [] });
      if (url === '/api/plugins/magpie/catalog') return envelope(emptyMagpieCatalog());
      if (url === '/api/plugins/sources/official/verify') return envelope({
        mode: 'package_verification_preview', install_approved: false, runtime_authorized: false, preview: feedPreview,
      });
      if (url === '/api/plugins/installs/fixture/approve') {
        installs = [feedApproved];
        return envelope({
          mode: 'plugin_install_approval', install_approved: true, enabled: false,
          runner_attached: false, runtime_authorized: false, install: feedApproved,
        });
      }
      if (url === '/api/plugins/installs/fixture/enable') {
        installs = [feedEnabled];
        return envelope({
          mode: 'plugin_install_lifecycle', runner_attached: false, runtime_authorized: false, install: feedEnabled,
        });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Fixture' }));
    const dialog = await screen.findByRole('dialog', { name: 'Fixture' });
    fireEvent.click(within(dialog).getByRole('button', { name: '校验版本' }));
    const result = await within(dialog).findByRole('region', { name: '校验结果' });
    expect(within(result).getByText('未签名（需显式确认）')).toBeTruthy();
    expect(within(result).getByText('此预览基于 A2A 目录声明的包摘要；未验证发布者签名，批准前请核对权限与来源。')).toBeTruthy();
    expect(calls.find(call => call.url === '/api/plugins/sources/official/verify')?.body).toEqual({
      plugin_id: 'fixture', version: '1.0.0', expected_source_revision: 1, expected_snapshot_revision: 1,
    });
    expect(buttonOf('批准安装此版本').disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('我确认安装未签名的插件包'));
    fireEvent.click(buttonOf('批准安装此版本'));
    await within(dialog).findByText('已批准安装（尚未启用）。');
    expect(calls.find(call => call.url === '/api/plugins/installs/fixture/approve')?.body).toEqual({
      source_id: 'official', version: '1.0.0', expected_install_revision: 0,
      expected_preview_revision: 1, acknowledge_unsigned: true, confirm_permission_change: false,
    });
    fireEvent.click(await within(dialog).findByRole('button', { name: '启用此版本' }));
    await within(dialog).findByText('配置已启用');
    expect(calls.find(call => call.url === '/api/plugins/installs/fixture/enable')?.body).toEqual({
      expected_revision: 1, version: '1.0.0',
    });
    expect(within(dialog).getByText('运行器未就绪（不参与路由）')).toBeTruthy();
  });

  it('explains feed refresh and unsigned acknowledgement refusals from server codes', async () => {
    let verifyMode: 'refresh' | 'preview' = 'refresh';
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/plugins/sources') return envelope({
        mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [feedSource()],
      });
      if (url === '/api/plugins/installs') return envelope({
        mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [],
      });
      if (url === '/api/plugins/installs/audit') return envelope({ mode: 'plugin_center_audit', events: [] });
      if (url === '/api/plugins/magpie/catalog') return envelope(emptyMagpieCatalog());
      if (url === '/api/plugins/sources/official/verify') {
        if (verifyMode === 'refresh') {
          return Response.json({ success: false, error: 'refresh required', code: 'feed_refresh_required' }, { status: 409 });
        }
        return envelope({
          mode: 'package_verification_preview', install_approved: false, runtime_authorized: false, preview: feedPreview,
        });
      }
      if (url === '/api/plugins/installs/fixture/approve' && method === 'POST') {
        return Response.json({ success: false, error: 'ack required', code: 'unsigned_acknowledgement_required' }, { status: 409 });
      }
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter autoOpen />);
    fireEvent.click(await screen.findByRole('button', { name: 'Fixture' }));
    const dialog = await screen.findByRole('dialog', { name: 'Fixture' });
    fireEvent.click(within(dialog).getByRole('button', { name: '校验版本' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('此社区目录快照缺少包地址，请先刷新目录后重试。');
    expect(within(dialog).queryByRole('region', { name: '校验结果' })).toBeNull();

    verifyMode = 'preview';
    fireEvent.click(within(dialog).getByRole('button', { name: '校验版本' }));
    await within(dialog).findByRole('region', { name: '校验结果' });
    fireEvent.click(screen.getByLabelText('我确认安装未签名的插件包'));
    fireEvent.click(buttonOf('批准安装此版本'));
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent)
      .toBe('未签名插件包需要显式勾选确认后才能批准安装。'));
  });

  it('creates a source with a2a_task_v1 and keeps the format immutable on edit', async () => {
    let saved: Record<string, unknown> | null = null;
    const puts: Array<Record<string, unknown>> = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/api/plugins/sources' && method === 'GET') return envelope({
        mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false,
        sources: saved ? [saved] : [],
      });
      if (url === '/api/plugins/sources/official-task' && method === 'PUT') {
        const body = JSON.parse(String(init?.body));
        puts.push(body);
        saved = {
          id: 'official-task', url: body.url, revision: puts.length, trusted_keys: body.trusted_keys,
          signature_format: 'a2a_task_v1', snapshot: null,
        };
        return envelope({
          mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, source: saved,
        });
      }
      if (url === '/api/plugins/installs') return envelope({
        mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [],
      });
      if (url === '/api/plugins/installs/audit') return envelope({ mode: 'plugin_center_audit', events: [] });
      if (url === '/api/plugins/magpie/catalog') return envelope(emptyMagpieCatalog());
      throw new Error(`Unexpected request ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter autoOpen />);
    await screen.findByRole('region', { name: '插件源' });
    fireEvent.change(screen.getByLabelText('插件源标识'), { target: { value: 'official-task' } });
    fireEvent.change(screen.getByLabelText('HTTPS 目录地址'), {
      target: { value: 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json' },
    });
    fireEvent.change(screen.getByLabelText('签名格式'), { target: { value: 'a2a_task_v1' } });
    fireEvent.click(screen.getByRole('button', { name: '保存插件源' }));
    expect((await screen.findByRole('alert')).textContent).toBe('a2a_task_v1 需要至少一个可信公钥，且创建后不可更改。');
    expect(puts).toHaveLength(0);

    const key = 'a'.repeat(64);
    fireEvent.change(screen.getByLabelText('可信公钥（每行 key_id=公钥，十六进制或 Base64）'), {
      target: { value: `publisher=${key}` },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存插件源' }));
    await screen.findByText('已保存插件源配置。');
    expect(puts[0]).toEqual({
      url: 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json',
      trusted_keys: [{ key_id: 'publisher', public_key: key }],
      expected_revision: 0, signature_format: 'a2a_task_v1',
    });

    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const formatSelect = screen.getByLabelText('签名格式') as HTMLSelectElement;
    expect(formatSelect.disabled).toBe(true);
    expect(formatSelect.value).toBe('a2a_task_v1');
    fireEvent.change(screen.getByLabelText('HTTPS 目录地址'), {
      target: { value: 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json?v=2' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存插件源' }));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]).toEqual({
      url: 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json?v=2',
      trusted_keys: [{ key_id: 'publisher', public_key: key }],
      expected_revision: 1,
    });
    expect('signature_format' in puts[1]).toBe(false);
  });

  it('opens a unique source/entry link without an ecosystem parameter and removes it on close', async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/plugins/sources') return envelope({
        mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [source],
      });
      if (url === '/api/plugins/installs') return envelope({
        mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [],
      });
      if (url === '/api/plugins/installs/audit') return envelope({ mode: 'plugin_center_audit', events: [] });
      if (url === '/api/plugins/magpie/catalog') return envelope(emptyMagpieCatalog());
      if (init?.method && init.method !== 'GET') throw new Error('Unexpected write');
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    function Probe() {
      const location = useLocation();
      return <div data-testid="probe">{location.pathname + location.search}</div>;
    }
    render(<MemoryRouter initialEntries={['/plugin-installations?source=custom&entry=fixture']}>
      <PluginInstallations /><Probe />
    </MemoryRouter>);
    const dialog = await screen.findByRole('dialog', { name: 'Fixture' });
    expect(screen.getByTestId('probe').textContent).toBe('/plugin-installations?source=custom&entry=fixture');
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByTestId('probe').textContent).toBe('/plugin-installations');
  });

  it('merges the Magpie catalog into the unified gallery with tier counts and an honest blocked install', async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/plugins/sources') return envelope({
        mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [source],
      });
      if (url === '/api/plugins/installs') return envelope({
        mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [],
      });
      if (url === '/api/plugins/installs/audit') return envelope({ mode: 'plugin_center_audit', events: [] });
      if (url === '/api/plugins/magpie/catalog') return envelope(magpieCatalogFixture);
      if (url === '/api/plugins/magpie/catalog/refresh') {
        expect(init?.method).toBe('POST');
        return envelope(magpieCatalogFixture);
      }
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter autoOpen />);

    const filter = await screen.findByRole('group', { name: '按生态来源筛选' });
    expect(within(filter).getByRole('button', { name: 'Magpie' }).textContent).toContain('3');
    fireEvent.click(within(filter).getByRole('button', { name: 'Magpie' }));
    const tiers = screen.getByRole('group', { name: 'Magpie 来源分级' });
    expect(within(tiers).getAllByRole('button').map(button => button.textContent)).toEqual([
      '全部3', 'Magpie 官方1', 'Magpie 推荐1', 'Magpie 社区1',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Weather Tools' }));
    const dialog = await screen.findByRole('dialog', { name: 'Weather Tools' });
    expect(within(dialog).getByText('weather-api')).toBeTruthy();
    expect(within(dialog).getByText('1,200')).toBeTruthy();
    expect(dialog.textContent).toContain('天气工具');
    const install = within(dialog).getByRole('button', { name: '安装并运行' }) as HTMLButtonElement;
    expect(install.disabled).toBe(true);
    expect(dialog.textContent).toContain('AIGX 当前未启用 Magpie 脚本宿主，目录可浏览/筛选，安装运行待宿主接入。');
    fireEvent.click(within(dialog).getByRole('button', { name: '刷新喜鹊目录' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      '/api/plugins/magpie/catalog/refresh', expect.objectContaining({ method: 'POST' }),
    ));
  });
});
