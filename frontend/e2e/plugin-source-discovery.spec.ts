import { expect, loginAsAdmin, test } from './fixtures';

test('A2A 源刷新后显示新条目和不支持原因，发现不触发安装', async ({page,pageErrors}) => {
  await loginAsAdmin(page);
  const fixture={id:'future-official-row',name:'Future Native Fixture',family:'agent',enabled:true,require_signed:true,
    status:'unsupported_protocol',releases:[{release_ref:'v-future',prerelease:false,
      artifact:{version:'4.2.0',target:'wasm32-unknown-unknown',sha256:'a'.repeat(64),size:203}}]};
  const prior={...fixture,id:'prior-official-row',name:'Prior Native Fixture',status:'listed_only',releases:[]};
  const sourceUrl='https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json';
  const baseline={id:'baseline-ci',url:'https://plugins.example.test/catalog.json',revision:1,trusted_keys:[]};
  let revision=1;
  const source=()=>({id:'official-ci',url:sourceUrl,revision:1,trusted_keys:[],snapshot:{
    revision,source_revision:1,catalog_sha256:(revision===1?'b':'c').repeat(64),fetched_at_utc_ms:1,schema_version:1,
    entries:[],omitted_entries:0,upstream_discovery:{feed_kind:'official',reported_revision:revision,packages:revision===1?[prior]:[prior,fixture]}
  }});
  let refreshes=0;
  const writes:string[]=[];
  page.on('request',request=>{
    const pathname=new URL(request.url()).pathname;
    if(pathname.startsWith('/api/plugins/') && request.method()!=='GET') writes.push(request.method()+' '+pathname);
  });
  await page.route('**/api/plugins/sources',r=>r.fulfill({json:{success:true,data:{
    mode:'plugin_source_configuration',install_approved:false,runtime_authorized:false,sources:[baseline,source()]
  }}}));
  await page.route('**/api/plugins/sources/official-ci/refresh',r=>{
    expect(r.request().method()).toBe('POST');
    expect(r.request().postDataJSON()).toEqual({expected_revision:1});
    refreshes++;revision=2;
    return r.fulfill({json:{success:true,data:{mode:'plugin_source_catalog_snapshot',
      install_approved:false,runtime_authorized:false,source:source()}}});
  });
  await page.route('**/api/plugins/installs',r=>r.fulfill({json:{success:true,data:{
    mode:'plugin_install_state',runner_attached:false,runtime_authorized:false,installs:[]
  }}}));
  await page.route('**/api/plugins/installs/audit',r=>r.fulfill({json:{success:true,data:{mode:'plugin_center_audit',events:[]}}}));
  await page.goto('/plugin-center');
  const overview=page.getByTestId('overview-center');
  const overviewRow=overview.getByTestId('overview-source-official-ci');
  await expect(overviewRow).toContainText('目录快照 v1');
  await overviewRow.getByText('源详情',{exact:true}).click();
  await expect(overviewRow.locator('dl div').filter({hasText:'仅发现'}).locator('dd')).toHaveText('1');
  await overview.locator('.plugin-overview-section-head')
    .getByRole('link',{name:/^前往安装管理(?:\s+→)?$/}).click();
  await page.waitForURL('**/plugin-installations');
  await expect(page.getByRole('heading', { level: 1, name: '插件安装管理' })).toBeVisible();
  const center=page.getByRole('region',{name:'插件安装与源',exact:true});
  await expect(center.getByRole('region',{name:'目录条目 · baseline-ci',exact:true})
    .getByText('尚无目录快照，请先刷新目录。',{exact:true})).toBeVisible();
  const officialRow=center.getByRole('region',{name:'插件源',exact:true}).getByRole('listitem')
    .filter({has:page.getByText('official-ci',{exact:true})});
  await officialRow.getByRole('button',{name:'查看目录',exact:true}).click();
  const catalog=center.getByRole('region',{name:'目录条目 · official-ci',exact:true});
  await expect(catalog.getByRole('heading',{name:'A2A 官方目录',exact:true})).toBeVisible();
  const priorRow=catalog.locator('details').filter({hasText:'Prior Native Fixture'});
  await expect(priorRow.getByText('仅发现',{exact:true})).toBeVisible();
  await expect(catalog.getByText('Future Native Fixture',{exact:true})).toHaveCount(0);
  expect(refreshes).toBe(0);
  await officialRow.getByRole('button',{name:'刷新目录',exact:true}).click();
  const futureRow=catalog.locator('details').filter({hasText:'Future Native Fixture'});
  await expect(futureRow.getByText('暂不支持此协议',{exact:true})).toBeVisible();
  await futureRow.getByText('Future Native Fixture',{exact:true}).click();
  await expect(futureRow.getByText(/上游声明的包（未下载）/)).toBeVisible();
  await expect(center.getByRole('button',{
    name:/^(校验版本|批准安装此版本|启用此版本)$/,includeHidden:true,
  })).toHaveCount(0);
  const types = catalog.getByLabel('筛选插件类型', { exact: true });
  await types.selectOption('scheduled_task');
  await expect(futureRow).toHaveCount(0);
  await types.selectOption('agent');
  await expect(futureRow).toBeVisible();
  await catalog.getByRole('searchbox',{name:'筛选上游插件',exact:true}).fill('future-official-row');
  await expect(catalog.getByText('Prior Native Fixture',{exact:true})).toHaveCount(0);
  await expect(futureRow).toBeVisible();
  expect(refreshes).toBe(1);
  expect(writes).toEqual(['POST /api/plugins/sources/official-ci/refresh']);
  await page.goto('/plugin-installations?kind=scheduled_task');
  const scoped = center.getByRole('region', {name:'目录条目 · official-ci',exact:true});
  if (await scoped.count() === 0) {
    await center.getByRole('region',{name:'插件源',exact:true}).getByRole('listitem')
      .filter({has:page.getByText('official-ci',{exact:true})})
      .getByRole('button',{name:'查看目录',exact:true}).click();
  }
  await expect(scoped.getByLabel('筛选插件类型', {exact:true})).toHaveValue('scheduled_task');
  await expect(scoped.getByText('Future Native Fixture',{exact:true})).toHaveCount(0);
  expect(writes).toEqual(['POST /api/plugins/sources/official-ci/refresh']);

  expect(pageErrors).toEqual([]);
});

test('常规插件中心拒绝 E2E 专用的非 HTTPS 源', async ({page,pageErrors})=>{
  await loginAsAdmin(page);
  await page.route('**/api/plugins/sources',r=>r.fulfill({json:{success:true,data:{
    mode:'plugin_source_configuration',install_approved:false,runtime_authorized:false,
    sources:[{id:'loopback-e2e-only',url:'http://127.0.0.1:9999/catalog.json',revision:1,trusted_keys:[]}],
  }}}));
  await page.route('**/api/plugins/installs',r=>r.fulfill({json:{success:true,data:{
    mode:'plugin_install_state',runner_attached:false,runtime_authorized:false,installs:[],
  }}}));
  await page.route('**/api/plugins/installs/audit',r=>r.fulfill({json:{success:true,data:{mode:'plugin_center_audit',events:[]}}}));
  await page.goto('/settings?tab=about&section=settings-sec-maintenance');
  await page.getByRole('link', { name: '前往安装管理', exact: true }).click();
  await page.waitForURL('**/plugin-installations');
  const center=page.getByRole('region',{name:'插件安装与源',exact:true});
  await expect(center.getByRole('alert')).toHaveText('无法读取插件中心。');
  await expect(center.getByRole('button',{name:'查看目录',exact:true})).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('插件安装页按精确版本显示来源与归档，查看详情不修改配置', async ({page,pageErrors}) => {
  await loginAsAdmin(page);
  const sha='c'.repeat(64);
  const source={id:'custom',url:'https://plugins.example.test/catalog.json',revision:1,trusted_keys:[],snapshot:{
    revision:1,source_revision:1,catalog_sha256:'b'.repeat(64),fetched_at_utc_ms:1,schema_version:2,omitted_entries:0,
    entries:[{id:'fixture',name:'Fixture',category:'agent',enabled:true,omitted_releases:0,releases:[{
      version:'1.0.0',enabled:true,prerelease:false,target:'wasm32-unknown-unknown',asset_url:'https://plugins.example.test/package.zip',
      size:10,sha256:sha,signature:{state:'absent'},
    }]}],
  }};
  const writes:string[]=[];
  page.on('request',r=>{if(new URL(r.url()).pathname.startsWith('/api/plugins/')&&r.method()!=='GET') writes.push(r.url());});
  await page.route('**/api/plugins/sources',r=>r.fulfill({json:{success:true,data:{
    mode:'plugin_source_configuration',install_approved:false,runtime_authorized:false,sources:[source]}}}));
  await page.route('**/api/plugins/installs',r=>r.fulfill({json:{success:true,data:{
    mode:'plugin_install_state',runner_attached:false,runtime_authorized:false,installs:[]}}}));
  await page.route('**/api/plugins/installs/audit',r=>r.fulfill({json:{success:true,data:{mode:'plugin_center_audit',events:[]}}}));
  await page.goto('/plugin-installations');
  const catalog=page.getByRole('region',{name:'目录条目 · custom'});
  await catalog.locator('summary').filter({hasText:'Fixture'}).click();
  await catalog.getByText('版本详情',{exact:true}).click();
  await expect(catalog.getByText(sha,{exact:true})).toBeVisible();
  await expect(catalog.getByText('没有与此来源和归档匹配的记录')).toBeVisible();
  await expect(catalog.getByText('目录和安装记录不能证明插件正在运行。')).toBeVisible();
  expect(writes).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('插件源移除冲突只能重新读取并确认，不会自动重试或刷新上游', async ({page, pageErrors}) => {
  await loginAsAdmin(page);
  const catalogBase = { url: 'https://plugins.example.test/catalog.json', trusted_keys: [], snapshot: null };
  const unrelated = { ...catalogBase, id: 'keep-source', revision: 1 };
  let revision = 3;
  let removed = false;
  const source = () => ({ ...catalogBase, id: 'remove-source', revision });
  const configuration = { mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false };
  const writes: string[] = [];
  const submittedRevisions: number[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/plugins/') && request.method() !== 'GET') writes.push(request.method() + ' ' + path);
  });
  await page.route('**/api/plugins/sources', route => route.fulfill({json:{success:true,data:{
    ...configuration, sources: removed ? [unrelated] : [source(), unrelated],
  }}}));
  await page.route('**/api/plugins/sources/remove-source', route => {
    expect(route.request().method()).toBe('DELETE');
    const submitted = route.request().postDataJSON().expected_revision;
    submittedRevisions.push(submitted);
    if (submitted !== revision) return route.fulfill({status:409,json:{success:false}});
    removed = true;
    return route.fulfill({json:{success:true,data:{...configuration,removed:true,source:source()}}});
  });
  await page.route('**/api/plugins/installs', route => route.fulfill({json:{success:true,data:{
    mode:'plugin_install_state',runner_attached:false,runtime_authorized:false,installs:[],
  }}}));
  await page.route('**/api/plugins/installs/audit', route => route.fulfill({json:{success:true,data:{mode:'plugin_center_audit',events:[]}}}));
  await page.goto('/plugin-installations');
  const sources = page.getByRole('region',{name:'插件源',exact:true});
  const target = sources.getByRole('listitem').filter({has:page.getByText('remove-source',{exact:true})});
  const open = target.getByRole('button',{name:'移除插件源',exact:true});
  const dialog = page.getByRole('dialog');
  await open.click();
  await expect(dialog.getByRole('button',{name:'取消',exact:true})).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect(writes).toEqual([]);

  revision = 4;
  await open.click();
  await dialog.getByRole('button',{name:'确认移除插件源',exact:true}).click();
  await expect(page.getByRole('alert')).toContainText('无法移除此源');
  await expect(target).toContainText('修订 3');
  expect(submittedRevisions).toEqual([3]);

  await sources.getByRole('button',{name:'重新加载',exact:true}).click();
  await expect(target).toContainText('修订 4');
  expect(submittedRevisions).toEqual([3]);
  await open.click();
  await dialog.getByRole('button',{name:'确认移除插件源',exact:true}).click();
  await expect(page.getByText('已移除插件源。',{exact:true})).toBeVisible();
  await expect(target).toHaveCount(0);
  await expect(sources.getByText('keep-source',{exact:true})).toBeVisible();
  expect(submittedRevisions).toEqual([3, 4]);
  expect(writes).toEqual(Array(2).fill('DELETE /api/plugins/sources/remove-source'));
  // Chromium logs the intentionally mocked conflict as a failed resource.
  const conflictLog = 'console: Failed to load resource: the server responded with a status of 409 (Conflict)';
  expect(pageErrors.filter(error => error !== conflictLog)).toEqual([]);
});

test('同名来源只打开本卡片的插件详情，精确旧链接不触发写入', async ({ page }) => {
  await loginAsAdmin(page);
  const named = 'Same Provider Display';
  const official = {
    id: 'native-gallery', url: 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json', revision: 1, trusted_keys: [],
    snapshot: { revision: 1, source_revision: 1, catalog_sha256: '1'.repeat(64), fetched_at_utc_ms: 1,
      schema_version: 1, entries: [], omitted_entries: 0, upstream_discovery: { feed_kind: 'official', packages: [{
        id: 'native-entry', name: named, family: 'agent', enabled: true, status: 'listed_only', releases: [],
      }] } }
  };
  const custom = {
    id: 'custom-gallery', url: 'https://plugins.example.test/catalog.json', revision: 1, trusted_keys: [],
    snapshot: { revision: 1, source_revision: 1, catalog_sha256: '2'.repeat(64), fetched_at_utc_ms: 1,
      schema_version: 2, omitted_entries: 0, entries: [{ id: 'custom-entry', name: named, category: 'agent',
        enabled: true, omitted_releases: 0, releases: [] }] }
  };
  const writes: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/plugins/') && request.method() !== 'GET') writes.push(request.method());
  });
  await page.route('**/api/plugins/sources', route => route.fulfill({json:{success:true,data:{
    mode:'plugin_source_configuration',install_approved:false,runtime_authorized:false,sources:[official,custom],
  }}}));
  await page.route('**/api/plugins/installs', route => route.fulfill({json:{success:true,data:{
    mode:'plugin_install_state',runner_attached:false,runtime_authorized:false,installs:[],
  }}}));
  await page.route('**/api/plugins/installs/audit', route => route.fulfill({json:{success:true,data:{mode:'plugin_center_audit',events:[]}}}));
  await page.goto('/plugin-installations');
  const gallery = page.getByRole('region', { name: '提供商插件', exact: true });
  await expect(gallery.getByRole('button', { name: named, exact: true })).toHaveCount(2);
  const mobile = page.viewportSize()!.width <= 767;
  const toggle = gallery.getByRole('button', { name: '筛选', exact: true });
  if (mobile) {
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(gallery.getByRole('searchbox')).toBeVisible();
    await toggle.click();
  }
  await gallery.getByRole('button', { name: '仅官方与推荐', exact: true }).click();
  if (mobile) {
    await toggle.click();
    await expect(toggle).toContainText('1');
    await expect(gallery.getByLabel('安装状态')).toBeHidden();
  }
  await expect(gallery.getByRole('button', { name: named, exact: true })).toHaveCount(1);
  await gallery.getByRole('button', { name: named, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: named, exact: true });
  await expect(dialog.getByText('native-entry', { exact: true })).toBeVisible();
  await expect(dialog.getByText('custom-entry', { exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  const linkedUrl = '/plugin-installations?ecosystem=custom&source=custom-gallery&entry=custom-entry&keep=one&keep=two';
  await page.goto(linkedUrl);
  await expect(dialog.getByText('custom-entry', { exact: true })).toBeVisible();
  await expect(dialog.getByText('native-entry', { exact: true })).toHaveCount(0);
  const historyLength = await page.evaluate(() => history.length);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/plugin-installations\?ecosystem=custom&keep=one&keep=two$/);
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  await page.reload();
  await expect(gallery.getByRole('button', { name: named, exact: true })).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await page.goto(linkedUrl);
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page).toHaveURL(/plugin-installations\?ecosystem=custom&keep=one&keep=two$/);
  await expect(dialog).toHaveCount(0);
  await page.goto('/plugin-installations?ecosystem=a2a');
  await gallery.getByRole('button', { name: '自定义源', exact: true }).click();
  const search = gallery.getByRole('searchbox');
  await search.fill('Same Provider');
  await gallery.getByRole('button', { name: '列表视图' }).click();
  await gallery.getByRole('button', { name: named, exact: true }).click();
  await expect(dialog.getByText('custom-entry', { exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/ecosystem=a2a$/);
  await expect(dialog).toHaveCount(0);
  await page.goForward();
  await expect(page).toHaveURL(/ecosystem=custom$/);
  await expect(dialog).toHaveCount(0);
  await expect(search).toHaveValue('Same Provider');
  await expect(gallery.getByRole('button', { name: '列表视图' })).toHaveAttribute('aria-pressed', 'true');
  await page.goto('/plugin-installations?ecosystem=custom&source=native-gallery&entry=custom-entry');
  await expect(page.getByText('未找到可唯一确认的插件详情。', {exact: true})).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('官方 feed 的 listed 包可在画廊详情校验、显式确认未签名并批准启用', async ({ page, pageErrors }) => {
  await loginAsAdmin(page);
  const h = (s: string) => s.repeat(64);
  const artifact = { version: '1.0.0', target: 'wasm32-unknown-unknown', sha256: h('c'), size: 10 };
  const permissions = {
    requires: ['clock.v1'], origins: [], helpers: [], domains: [], notify: false, captcha: false,
    additional_fields: [], roots: {}, uninspected_permission_fields: 0,
  };
  const source = {
    id: 'official', url: 'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json', revision: 1,
    trusted_keys: [], signature_format: 'detached_zip_sha256',
    snapshot: {
      revision: 1, source_revision: 1, catalog_sha256: h('b'), fetched_at_utc_ms: 1, schema_version: 1,
      entries: [], omitted_entries: 0,
      upstream_discovery: {
        feed_kind: 'official', reported_revision: 3,
        packages: [{
          id: 'feed-provider', name: 'Feed Provider', family: 'agent', enabled: true, status: 'listed_only',
          releases: [{ release_ref: 'v1.0.0', prerelease: false, artifact }],
        }],
      },
    },
  };
  const versionRecord = (installed: boolean) => ({
    version: '1.0.0', package_kind: 'provider_wasm', category: 'agent', source_id: 'official',
    source_revision: 1, snapshot_revision: 1, catalog_sha256: h('b'),
    archive_sha256: h('c'), archive_bytes: 10, module_sha256: h('d'), module_bytes: 8,
    signature_state: 'unsigned', signature_detail: 'feed_digest_only', verification_state: 'unsigned',
    permissions, permissions_digest: h('e'),
    approval: {
      approved_by: 'admin', approved_at_utc_ms: 1, revision: 1, permissions_digest: h('e'),
      archive_sha256: h('c'), module_sha256: h('d'), signature_state: 'unsigned',
      permission_change_confirmed: false,
    },
    installed, installed_at_utc_ms: installed ? 2 : null, last_activated_at_utc_ms: installed ? 2 : null,
  });
  const preview = {
    source_id: 'official', plugin_id: 'feed-provider', version: '1.0.0', preview_revision: 1,
    source_revision: 1, snapshot_revision: 1, catalog_sha256: h('b'), package_kind: 'provider_wasm',
    category: 'agent', target: 'wasm32-unknown-unknown', archive_sha256: h('c'), archive_bytes: 10,
    declared_sha256: h('c'), declared_bytes: 10, module_sha256: h('d'), module_bytes: 8,
    digest_state: 'matched', module_digest_state: 'computed_binding', signature_state: 'unsigned',
    signature_detail: 'feed_digest_only', verification_state: 'unsigned', permissions,
    permissions_digest: h('e'), layout_findings: [], verified_at_utc_ms: 1, feed_candidate: true,
  };
  let installs: unknown[] = [];
  const writes: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/plugins/') && request.method() !== 'GET') writes.push(request.method() + ' ' + url.pathname);
  });
  await page.route('**/api/plugins/sources', route => route.fulfill({ json: { success: true, data: {
    mode: 'plugin_source_configuration', install_approved: false, runtime_authorized: false, sources: [source],
  } } }));
  await page.route('**/api/plugins/installs', route => route.fulfill({ json: { success: true, data: {
    mode: 'plugin_install_state', runner_attached: false, runtime_authorized: false, installs,
  } } }));
  await page.route('**/api/plugins/installs/audit', route => route.fulfill({ json: { success: true, data: { mode: 'plugin_center_audit', events: [] } } }));
  await page.route('**/api/plugins/sources/official/verify', route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({
      plugin_id: 'feed-provider', version: '1.0.0', expected_source_revision: 1, expected_snapshot_revision: 1,
    });
    return route.fulfill({ json: { success: true, data: {
      mode: 'package_verification_preview', install_approved: false, runtime_authorized: false, preview,
    } } });
  });
  await page.route('**/api/plugins/installs/feed-provider/approve', route => {
    expect(route.request().postDataJSON()).toEqual({
      source_id: 'official', version: '1.0.0', expected_install_revision: 0, expected_preview_revision: 1,
      acknowledge_unsigned: true, confirm_permission_change: false,
    });
    const install = { plugin_id: 'feed-provider', revision: 1, state: 'approved', active_version: null,
      versions: { '1.0.0': versionRecord(false) } };
    installs = [install];
    return route.fulfill({ json: { success: true, data: {
      mode: 'plugin_install_approval', install_approved: true, enabled: false,
      runner_attached: false, runtime_authorized: false, install,
    } } });
  });
  await page.route('**/api/plugins/installs/feed-provider/enable', route => {
    expect(route.request().postDataJSON()).toEqual({ expected_revision: 1, version: '1.0.0' });
    const install = { plugin_id: 'feed-provider', revision: 2, state: 'enabled', active_version: '1.0.0',
      versions: { '1.0.0': versionRecord(true) } };
    installs = [install];
    return route.fulfill({ json: { success: true, data: {
      mode: 'plugin_install_lifecycle', runner_attached: false, runtime_authorized: false, install,
    } } });
  });
  await page.goto('/plugin-installations');
  const gallery = page.getByRole('region', { name: '提供商插件', exact: true });
  await gallery.getByRole('button', { name: 'Feed Provider', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Feed Provider', exact: true });
  await dialog.getByRole('button', { name: '校验版本', exact: true }).click();
  const result = dialog.getByRole('region', { name: '校验结果', exact: true });
  await expect(result.getByText('未签名（需显式确认）', { exact: true })).toBeVisible();
  await expect(result.getByText('此预览基于 A2A 目录声明的包摘要；未验证发布者签名，批准前请核对权限与来源。', { exact: true })).toBeVisible();
  const approve = result.getByRole('button', { name: '批准安装此版本', exact: true });
  await expect(approve).toBeDisabled();
  await result.getByLabel('我确认安装未签名的插件包').check();
  await approve.click();
  const installed = dialog.getByRole('region', { name: '已安装状态', exact: true });
  await expect(installed.getByText('已批准', { exact: true })).toBeVisible();
  await installed.getByRole('button', { name: '启用此版本', exact: true }).click();
  await expect(installed.getByText('配置已启用', { exact: true })).toBeVisible();
  expect(writes).toEqual([
    'POST /api/plugins/sources/official/verify',
    'POST /api/plugins/installs/feed-provider/approve',
    'POST /api/plugins/installs/feed-provider/enable',
  ]);
  expect(pageErrors).toEqual([]);
});
