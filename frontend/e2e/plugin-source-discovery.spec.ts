import { expect, loginAsAdmin, test } from './fixtures';

test('A2A 源刷新后显示新条目和不支持原因，发现不触发安装', async ({page,pageErrors}) => {
  await loginAsAdmin(page);
  const fixture={id:'future-official-row',name:'Future Native Fixture',family:'agent',enabled:true,require_signed:true,
    status:'unsupported_protocol',releases:[{release_ref:'v-future',prerelease:false,
      artifact:{version:'4.2.0',target:'wasm32-unknown-unknown',sha256:'a'.repeat(64),size:203}}]};
  const prior={...fixture,id:'prior-official-row',name:'Prior Native Fixture',status:'listed_only',releases:[]};
  const sourceUrl='https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json';
  let revision=1;
  const source=()=>({id:'official-ci',url:sourceUrl,revision:1,trusted_keys:[],snapshot:{
    revision,source_revision:1,catalog_sha256:(revision===1?'b':'c').repeat(64),fetched_at_utc_ms:1,schema_version:1,
    entries:[],omitted_entries:0,upstream_discovery:{feed_kind:'official',reported_revision:revision,packages:revision===1?[prior]:[prior,fixture]}
  }});
  let refreshes=0;
  const forbidden:string[]=[];
  await page.route('**/api/plugins/**',async r=>{
    const pathname=new URL(r.request().url()).pathname;
    if(r.request().method()!=='GET' && !pathname.endsWith('/refresh')) forbidden.push(pathname);
    return r.fallback();
  });
  await page.route('**/api/plugins/sources',r=>r.fulfill({json:{success:true,data:{
    mode:'plugin_source_configuration',install_approved:false,runtime_authorized:false,sources:[source()]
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
  await expect(overview.getByTestId('overview-source-official-ci')).toContainText('目录快照 v1');
  await overview.locator('.plugin-overview-section-head')
    .getByRole('link',{name:/^前往插件中心(?:\s+→)?$/}).click();
  await page.waitForURL(url=>url.pathname==='/settings' && url.searchParams.get('tab')==='about'
    && url.searchParams.get('section')==='settings-sec-maintenance');
  const center=page.getByRole('region',{name:'插件中心',exact:true});
  await center.getByRole('button',{name:'打开插件中心'}).click();
  await expect(center.getByText('Prior Native Fixture')).toBeVisible();
  await expect(center.getByText('Future Native Fixture')).toHaveCount(0);
  expect(refreshes).toBe(0);
  await center.getByRole('button',{name:'刷新目录',exact:true}).click();
  await expect(center.getByText('Future Native Fixture')).toBeVisible();
  await expect(center.getByText('暂不支持此协议')).toBeVisible();
  await center.getByText('Future Native Fixture').click();
  await expect(center.getByText(/上游声明的包（未下载）/)).toBeVisible();
  await expect(center.getByRole('button',{name:/校验版本|批准安装|启用版本/})).toHaveCount(0);
  await center.getByRole('searchbox',{name:'筛选上游插件'}).fill('future-official-row');
  await expect(center.getByText('Prior Native Fixture')).toHaveCount(0);
  expect(refreshes).toBe(1);
  expect(forbidden).toEqual([]);
  expect(pageErrors).toEqual([]);
});
