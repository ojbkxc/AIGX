import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PluginCenter from './PluginCenter';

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

function buttonOf(text: string): HTMLButtonElement {
  const node = screen.getByText(text).closest('button');
  if (!node) throw new Error(`Button not found: ${text}`);
  return node;
}

describe('plugin center lifecycle UI', () => {
  it('filters the shared workspace without writing or inventing Magpie installs', async () => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      switch (String(input)) {
        case '/api/plugins/sources': return envelope({mode:'plugin_source_configuration',install_approved:false,runtime_authorized:false,sources:[source]});
        case '/api/plugins/installs': return envelope({mode:'plugin_install_state',runner_attached:false,runtime_authorized:false,installs:[]});
        case '/api/plugins/installs/audit': return envelope({mode:'plugin_center_audit',events:[]});
        default: throw Error('Unexpected request');
      }
    });
    vi.stubGlobal('fetch',fetch);
    render(<PluginCenter autoOpen initialEcosystem="magpie" />);
    expect(await screen.findByRole('region',{name:'Magpie 软件包'})).toBeTruthy();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole('button',{name:'保存插件源'})).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:'Agent2API'}));
    expect(await screen.findByRole('button',{name:'保存插件源'})).toBeTruthy();
    expect(screen.queryByRole('region',{name:'Magpie 软件包'})).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:'全部来源'}));
    expect(screen.queryByRole('button',{name:/^Magpie$/})).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([false, true])('confirms revision-bound source removal (conflict: %s)', async conflict => {
    let removed = false;
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      switch (String(input)) {
        case '/api/plugins/sources': return envelope({ mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: removed ? [] : [source] });
        case '/api/plugins/installs': return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [] });
        case '/api/plugins/installs/audit': return envelope({ mode: 'plugin_center_audit', events: [] });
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

  it('lists newly discovered upstream releases after explicit server refresh, without offering download or install', async () => {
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
    expect(screen.getByText(/上游声明的包（未下载）/)).toBeTruthy();
    expect(screen.queryByText('批准安装此版本')).toBeNull();
    fireEvent.change(screen.getByRole('searchbox',{name:'筛选上游插件'}),{target:{value:'known-upstream'}});
    expect(sourceCatalog.queryByText('Future Provider')).toBeNull();
    expect(sourceCatalog.getByText('Known Provider')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button',{name:'查看目录'})[1]);
    expect(buttonOf('校验版本').disabled).toBe(false);
    expect(fetch.mock.calls.filter(([,opts])=>opts?.method==='POST').map(([url])=>url)).toEqual(['/api/plugins/sources/official/refresh']);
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
    expect(fetch).toHaveBeenCalledTimes(3);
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
        default: throw Error('Unexpected request');
      }
    });
    vi.stubGlobal('fetch', fetch);
    render(<PluginCenter autoOpen />);
    const catalog = await screen.findByRole('region', { name: '目录条目 · custom' });
    fireEvent.click(within(catalog).getByText('版本详情'));
    expect(within(catalog).getByText(expected)).toBeTruthy();
    expect(within(catalog).getByText('目录和安装记录不能证明插件正在运行。')).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('keeps unfamiliar catalog families visible without offering execution or verification', async () => {
    const unknown = { ...source.snapshot.entries[0], id: 'community-package', category: 'community_provider' };
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      switch (String(input)) {
        case '/api/plugins/sources': return envelope({ mode: 'plugin_source_configuration', install_approved: false,
          runtime_authorized: false, sources: [{ ...source, snapshot: { ...source.snapshot, entries: [unknown, ...source.snapshot.entries] } }] });
        case '/api/plugins/installs': return envelope({ mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs: [] });
        case '/api/plugins/installs/audit': return envelope({ mode: 'plugin_center_audit', events: [] });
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
    expect(fetch).toHaveBeenCalledTimes(3);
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
});
