// Authenticated real gateway/API and built admin page, using disposable
// normalized #127 snapshot data. The Rust parser fixture separately tests
// converting publisher JSON. This test does not contact the public CDN.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, devices } from '../../frontend/node_modules/playwright-core/index.mjs';

export async function verifyNativeDiscovery({workdir,dataDir,base,api,adminToken,customerToken,log}) {
  const origin=new URL(base);
  assert.equal(origin.protocol,'http:');
  assert.equal(origin.hostname,'127.0.0.1');
  assert.ok(path.basename(workdir).startsWith('aigx-browser-e2e-native-discovery-'));
  assert.equal(dataDir,path.join(workdir,'data'));
  const dbFile=path.join(dataDir,'data','aigx.db');
  assert.ok(fs.existsSync(dbFile),'disposable CI SQLite must already exist');
  assert.ok(fs.realpathSync(dbFile).startsWith(fs.realpathSync(workdir)+path.sep));
  const id='e2e-native-discovery';
  const baselineId='e2e-baseline-https';
  const sourceUrl='https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json';
  const pathRoot='/api/plugins/sources';
  const initial=await api(base,'GET',pathRoot,undefined,adminToken);
  assert.equal(initial.status,200);
  assert.deepEqual(initial.body.data.sources,[],'native discovery requires a dedicated fresh gateway');
  const invalid=await api(base,'PUT',pathRoot+'/e2e-http-must-be-refused',{
    url:'http://127.0.0.1:1/catalog.json',trusted_keys:[],expected_revision:0,
  },adminToken);
  assert.equal(invalid.status,400,'isolated gateway must reject the lifecycle-only HTTP source');
  const baseline=await api(base,'PUT',pathRoot+'/'+baselineId,{
    url:'https://plugins.example.test/catalog.json',trusted_keys:[],expected_revision:0,
  },adminToken);
  assert.equal(baseline.status,200);
  assert.equal(baseline.body.data.source.snapshot,undefined);
  const save=await api(base,'PUT',pathRoot+'/'+id,{
    url:sourceUrl,trusted_keys:[],expected_revision:0,
  },adminToken);
  assert.equal(save.status,200);
  assert.equal(save.body.data.source.revision,1);
  assert.equal(save.body.data.source.snapshot,undefined);
  for(const token of [undefined,customerToken]) {
    const denied=await api(base,'GET',pathRoot,undefined,token);
    assert.ok([401,403].includes(denied.status),'native source snapshots require a real administrator');
  }
  // An incorrect source revision never fetches the public CDN.
  const stale=await api(base,'POST',pathRoot+'/'+id+'/refresh',{expected_revision:2},adminToken);
  assert.equal(stale.status,409);
  const common={family:'agent',enabled:true,require_signed:true,
    releases:[{release_ref:'v4.2.0',prerelease:false,artifact:{version:'4.2.0',
      target:'wasm32-unknown-unknown',sha256:'a'.repeat(64),size:203}}]};
  const listed={...common,id:'e2e-native-listed',name:'Native Listed Fixture',status:'listed_only'};
  const unsupported={...common,id:'e2e-native-unsupported',name:'Native Unsupported Fixture',status:'unsupported_protocol'};
  const snapshot={revision:1,source_revision:1,catalog_sha256:'b'.repeat(64),fetched_at_utc_ms:Date.now(),
    schema_version:1,entries:[],omitted_entries:0,upstream_discovery:{feed_kind:'official',reported_revision:1,
      packages:[listed,unsupported]}};
  // Write the contract fixture only to the isolated CI registry, after the
  // authenticated endpoint has created the source. No new runtime hook or
  // weaker fetch policy is introduced to imitate an official HTTPS host.
  const db=new DatabaseSync(dbFile);
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const key='plugin_center:v1';
    const row=db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
    assert.ok(row,'real admin save should create the registry');
    const book=JSON.parse(row.value);
    assert.equal(book.sources[id]?.url,sourceUrl);
    assert.equal(book.snapshots[id],undefined);
    book.snapshots[id]=snapshot;
    const updated=db.prepare('UPDATE kv SET value = ? WHERE key = ? AND value = ?')
      .run(JSON.stringify(book),key,row.value);
    assert.equal(updated.changes,1,'CI fixture must not overwrite concurrent writes');
  } finally {db.close();}

  const result=await api(base,'GET',pathRoot,undefined,adminToken);
  assert.equal(result.status,200);
  assert.equal(result.body.data.install_approved,false);
  const sources=result.body.data.sources;
  assert.deepEqual(sources.map(source=>source.id).sort(),[baselineId,id].sort(),
    'isolated discovery registry must contain only the two HTTPS sources');
  assert.deepEqual(sources.find(s=>s.id===baselineId),baseline.body.data.source);
  assert.deepEqual(sources.find(s=>s.id===id)?.snapshot,snapshot);
  // Feed packages are verifiable/installable only through a real verified
  // preview plus explicit unsigned acknowledgement. Unsupported entries and
  // undeclared versions are refused before any archive lookup.
  const unsupportedVerify=await api(base,'POST',pathRoot+'/'+id+'/verify',{plugin_id:unsupported.id,version:'4.2.0',
    expected_source_revision:1,expected_snapshot_revision:1},adminToken);
  assert.equal(unsupportedVerify.status,422,'unsupported protocol discovery entries must not resolve an archive');
  const missingVerify=await api(base,'POST',pathRoot+'/'+id+'/verify',{plugin_id:listed.id,version:'9.9.9',
    expected_source_revision:1,expected_snapshot_revision:1},adminToken);
  assert.equal(missingVerify.status,422,'an undeclared discovery version must not resolve an archive');
  // This isolated test never contacts the public CDN, so the listed official
  // candidate is only checked up to the pre-verification approval fence.
  for(const entry of [listed,unsupported]) {
    const approve=await api(base,'POST','/api/plugins/installs/'+entry.id+'/approve',{source_id:id,version:'4.2.0',
      expected_install_revision:0,expected_preview_revision:1,acknowledge_unsigned:false,
      confirm_permission_change:false},adminToken);
    assert.equal(approve.status,409,'discovery without a verified preview must not become installable');
  }

  const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined});
  try {
    for(const profile of ['Desktop Chrome','Pixel 5']) {
      const page=await browser.newPage({...devices[profile],locale:'zh-CN'});
      try {
        const writes=[];
        page.on('request',r=>{
          const pathname=new URL(r.url()).pathname;
          if(pathname.startsWith('/api/plugins/') && r.method()!=='GET') writes.push(r.method()+' '+pathname);
        });
        // Use the existing real administrator session, not a forged API token.
        await page.addInitScript(({token})=>{
          localStorage.setItem('token',token);
          localStorage.setItem('expires_at',String(Date.now()+600000));
          localStorage.setItem('role','admin');
          localStorage.setItem('username','admin');
          localStorage.setItem('i18n_lang','zh');
        },{token:adminToken});
        await page.goto(base+'/plugin-center');
        const overview=page.getByTestId('overview-center');
        const row=overview.getByTestId('overview-source-'+id);
        await row.getByText('源详情',{exact:true}).click();
        assert.equal(await row.locator('dl div').filter({hasText:'仅发现'}).locator('dd').textContent(),'2');
        await overview.locator('.plugin-overview-section-head')
          .getByRole('link',{name:/^前往安装管理(?:\s+→)?$/}).click();
        await page.waitForURL(url=>url.pathname==='/plugin-installations');
        const panel=page.getByRole('region',{name:'插件安装与源',exact:true});
        const sourceList=panel.getByRole('region',{name:'插件源',exact:true});
        const selectSource=sourceId=>sourceList.getByRole('listitem')
          .filter({has:page.getByText(sourceId,{exact:true})})
          .getByRole('button',{name:'查看目录',exact:true}).click();
        await selectSource(baselineId);
        const baselineCatalog=panel.getByRole('region',{name:'目录条目 · '+baselineId,exact:true});
        await baselineCatalog.getByText('尚无目录快照，请先刷新目录。',{exact:true}).waitFor({state:'visible'});
        await selectSource(id);
        const catalog=panel.getByRole('region',{name:'目录条目 · '+id,exact:true});
        await catalog.getByRole('heading',{name:'A2A 官方目录',exact:true}).waitFor({state:'visible'});
        const listedRow=catalog.locator('details').filter({hasText:'Native Listed Fixture'});
        const unsupportedRow=catalog.locator('details').filter({hasText:'Native Unsupported Fixture'});
        await listedRow.getByText('仅发现',{exact:true}).waitFor({state:'visible'});
        await unsupportedRow.getByText('暂不支持此协议',{exact:true}).waitFor({state:'visible'});
        await listedRow.getByText('仅发现',{exact:true}).click();
        await listedRow.getByRole('button',{name:'校验版本',exact:true}).waitFor({state:'visible'});
        assert.equal(await listedRow.getByRole('button',{
          name:/^(批准安装此版本|启用此版本)$/,includeHidden:true,
        }).count(),0,'feed candidates require a verified preview before approval or enable');
        await unsupportedRow.getByText('Native Unsupported Fixture',{exact:true}).click();
        await unsupportedRow.getByText(/上游声明的包（未下载）/).waitFor({state:'visible'});
        assert.equal(await unsupportedRow.getByRole('button',{
          name:/^(校验版本|批准安装此版本|启用此版本)$/,includeHidden:true,
        }).count(),0);
        assert.deepEqual(writes,[],profile+' discovery must make no plugin writes');
      } finally {await page.close();}
    }
  } finally {await browser.close();}
  log('PASS — 真实管理员 API 及桌面/移动浏览器读取原生发现快照；普通用户、过期刷新、校验及安装均受围栏约束（未联系 CDN）');
}
