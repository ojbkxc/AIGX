import { expect, loginAsAdmin, test } from './fixtures';

const provider = 'agent2api-wasm-codearts', tenant = 'default', label = '同名模型账号';
const linkedId = '00000000-0000-4000-8000-000000000051';
const newId = '00000000-0000-4000-8000-000000000052';
const enrollment = '00000000-0000-4000-8000-000000000053';
const instance = '00000000-0000-4000-8000-000000000054';
const lock = { id: provider, version:'0.1.0', target:'wasm32-unknown-unknown',
  archive_bytes:1024, archive_sha256:'a'.repeat(64), catalog_sha256:'b'.repeat(64) };
const book = '/api/plugins/provider-accounts', pre = '/api/plugins/accounts/pre-enrollments';
const catalogPath = pre + '/' + enrollment + '/catalog';

function registered(id: string, bound: boolean) {
  const generation = bound ? 2 : 1;
  return { id, label, tenant_id:tenant, provider, generation, revision:generation, source_lock:lock,
    channel_id:'test-channel', status:bound ? 'active' : 'pending_login', pre_enroll_account_id:bound ? enrollment : null,
    credential:{ present:bound, version:bound ? 1 : null, updated_at_ms:bound ? 25 : null, expires_at_ms:null },
    dispatch:{ eligible:bound, reason:bound ? 'eligible' : 'login_pending', tenant_id:tenant, account_id:id,
      channel_id:'test-channel', provider, generation }, login_session:null, created_at_ms:10, updated_at_ms:25 };
}
const linked = registered(linkedId, true), pending = registered(newId, false);
const emptyCatalog = {
  account_id:enrollment, provider_account_id:linkedId, provider_account_status:'active', account_label:label,
  tenant_id:tenant, provider, instance_id:instance, account_revision:1, account_status:'pre_enrolled',
  plugin_version:lock.version, target:lock.target, source_lock:lock, catalog_revision:0, catalog_state:'not_staged',
  origin:'manual_staging', sync_state:'manual', sync_error:null, staged_models:[], audited_model_ids:[], approved_aliases:[],
  published:false, published_models:[], publication_blockers:[], route_available:false, models:[],
  source:{ kind:'plugin_account', account_id:enrollment, provider, plugin_version:lock.version, target:lock.target },
};
function focus(id: string, gen: number, includeEnrollment = false) {
  const query = new URLSearchParams({ tab:'review', registry_account:id, tenant, provider, generation:String(gen) });
  if (includeEnrollment) query.set('catalog_account', enrollment);
  return '/model-manage?' + query;
}

test('new and same-name linked accounts resolve independently in model review; an empty directory does not publish or probe', async ({page}) => {
  await loginAsAdmin(page);
  let created = false;
  const visible = () => created ? [linked,pending] : [linked];
  const writes: string[] = [], details: string[] = [], dataPlane: string[] = [];
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith('/api/') && !['GET','HEAD','OPTIONS'].includes(req.method())) writes.push(req.method()+' '+path);
    if (path.startsWith('/v1/')) dataPlane.push(path);
  });
  await page.route('**/api/plugins/**', route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    const ok = (data: unknown) => route.fulfill({json:{success:true,data}});
    if (req.method() === 'POST' && !created && path === book) {
      expect(req.postDataJSON()).toMatchObject({ provider, tenant_id:tenant, label, source_lock:lock });
      expect(req.postDataJSON().pre_enroll_account_id).toBeUndefined();
      created = true; return ok({account:pending});
    }
    if (req.method() !== 'GET') return route.fulfill({status:405,json:{success:false}});
    if (path === book) return ok({accounts:visible()});
    if (path === book+'/create-options') return ok({providers:[{provider,label:'CodeArts',version:lock.version,
      family:'agent',runtime_authorized:false,source_locks:[lock],pre_enrollments:[]}]});
    if (path === book+'/connections') return ok({connections:[]});
    if (path === book+'/usage/snapshot') return ok({at:null,results:[]});
    if (path === book+'/groups' || path === book+'/provider-groups') return ok({groups:[]});
    if (path === book+'/'+newId+'/login-methods') return ok({methods:[]});
    const account = visible().find(r => path === book+'/'+r.id);
    if (account) return ok({account});
    if (path === '/api/plugins/account-catalog') return ok({route_version:0,runner_ready:false,accounts:[emptyCatalog],aliases:[],
      registry_accounts:visible().map(r => ({provider_account_id:r.id,tenant_id:tenant,provider,plugin_id:lock.id,label,
        generation:r.generation,revision:r.revision,status:r.status,binding_state:r.pre_enroll_account_id?'linked':'unlinked',
        catalog_account_id:r.pre_enroll_account_id}))});
    if (path === pre) return ok({accounts:[{id:enrollment,instance_id:instance,revision:1,status:'pre_enrolled',source_lock:lock,runtime_authorized:false}]});
    if (path.startsWith(pre+'/')) details.push(path);
    if (path === catalogPath) return ok({catalog:{ account_id:enrollment,instance_id:instance,account_revision:1,catalog_revision:0,
      source_lock:lock,model_ids:[],state:'not_staged',approved_model_ids:[],approved_aliases:[],origin:'manual_staging',
      sync_state:'manual',sync_error:null,route_preflight:[],publication_blockers:[],published:false,customer_visible:false,
      route_eligible:false,route_version:0,published_models:[] }});
    return route.fallback();
  });
  await page.goto('/channels?tab=provider-accounts');
  const accounts = page.getByRole('region',{name:'账号',exact:true});
  const row = (id: string) => accounts.locator('[data-account-id="'+id+'"]');
  await expect(row(linkedId)).toBeVisible();
  await expect(row(newId)).toHaveCount(0);
  await accounts.getByRole('button',{name:'添加账号',exact:true}).click();
  const add = page.getByRole('dialog');
  await add.getByRole('button',{name:/CodeArts/}).click();
  await add.getByLabel(/备注名（可选/).fill(label);
  await add.getByLabel('租户标识（可选）').fill(tenant);
  await add.getByRole('button',{name:'创建账号',exact:true}).click();
  await expect.poll(() => created).toBe(true);
  await page.reload();
  const pendingLink = row(newId).getByRole('link',{name:'查看模型管理',exact:true});
  await expect(pendingLink).toHaveAttribute('href',focus(newId,1));
  await pendingLink.click();
  const directory = page.getByRole('region',{name:'插件账号',exact:true});
  await expect(directory).toContainText(newId);
  await expect(directory).not.toContainText(linkedId);
  await expect(directory.getByRole('button',{name:'创建并关联模型目录'})).toBeDisabled();
  await expect(page.getByRole('button',{name:'模型草稿',exact:true})).toHaveCount(0);
  expect(details).toEqual([]);
  const back = directory.getByRole('link',{name:'前往账号页'});
  await expect(back).toHaveAttribute('href','/channels?'+new URLSearchParams({tab:'provider-accounts',account:newId,tenant,provider,generation:'1'}));
  await back.click();
  const settings = page.getByRole('dialog');
  await expect(settings.getByText(newId,{exact:true})).toBeVisible();
  await expect(settings.getByText(linkedId,{exact:true})).toHaveCount(0);
  await page.keyboard.press('Escape');

  const linkedLink = row(linkedId).getByRole('link',{name:'查看审核模型',exact:true});
  await expect(linkedLink).toHaveAttribute('href',focus(linkedId,2,true));
  await linkedLink.click();
  await expect(directory).toContainText(linkedId);
  await expect(directory).not.toContainText(newId);
  await expect(page.getByText('当前筛选下没有账号模型行。',{exact:true})).toBeVisible();
  expect(details).toEqual([]);
  await page.getByRole('button',{name:'模型草稿',exact:true}).click();
  await expect(page.getByRole('region',{name:'模型草稿',exact:true}).getByLabel('模型标识（每行一个）')).toHaveValue('');
  expect([...new Set(details)]).toEqual([catalogPath]);
  const before = details.slice();
  await page.goto(focus(linkedId,3,true));
  await expect(page.getByTestId('model-review-focus-note')).toBeVisible();
  await expect(directory).toHaveCount(0);
  await expect(page.getByRole('button',{name:'模型草稿',exact:true})).toHaveCount(0);
  expect(details).toEqual(before);
  expect(writes).toEqual(['POST '+book]);
  expect(dataPlane).toEqual([]);
});
