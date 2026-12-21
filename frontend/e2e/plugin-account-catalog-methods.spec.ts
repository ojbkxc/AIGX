import { test, expect, loginAsAdmin } from './fixtures';

test('插件账号目录：声明只读，远端刷新与旧版同步由管理员分别确认', async ({page, pageErrors}) => {
  await loginAsAdmin(page);
  const source = {id:'fixture-account-catalog',version:'1.0.0',target:'wasm32-unknown-unknown',
    catalog_sha256:'a'.repeat(64),archive_sha256:'b'.repeat(64),archive_bytes:100};
  const account = {id:'00000000-0000-4000-8000-000000000001',instance_id:'00000000-0000-4000-8000-000000000003',
    revision:1,status:'pre_enrolled',source_lock:source,runtime_authorized:false};
  const bothRevisions = {expected_account_revision:1,expected_catalog_revision:1};
  const catalog = {account_id:account.id,instance_id:account.instance_id,account_revision:1,catalog_revision:1,
    source_lock:source,model_ids:['upstream-a'],state:'approved',approved_model_ids:['upstream-a'],
    approved_aliases:[{alias:'public-a',model_id:'upstream-a'}],origin:'plugin_sync',sync_state:'fresh',sync_error:null,
    route_preflight:[],publication_blockers:[],published:false,customer_visible:false,route_eligible:false,
    route_version:2,published_models:[]};
  const base = '/api/plugins/accounts/pre-enrollments', path = base+'/'+account.id+'/catalog';
  const calls:string[]=[];
  await page.route('**/api/plugins/**', async route => {
    const urlPath = new URL(route.request().url()).pathname;
    calls.push(route.request().method()+' '+urlPath);
    if (route.request().method()==='GET' && urlPath==='/api/plugins/account-catalog')
      return route.fulfill({json:{success:true,data:{route_version:0,runner_ready:false,accounts:[],aliases:[]}}});
    if (route.request().method()==='GET' && urlPath===base)
      return route.fulfill({json:{success:true,data:{accounts:[account]}}});
    if (route.request().method()==='GET' && urlPath===path)
      return route.fulfill({json:{success:true,data:{catalog}}});
    if (route.request().method()==='POST' && urlPath===path+'/inspect') {
      expect(route.request().postDataJSON()).toEqual(bothRevisions);
      return route.fulfill({json:{success:true,data:{inspection:{account_id:account.id,account_revision:1,catalog_revision:1,
        method:'models.list',model_ids:['declared-only'],error_code:null,remote_refresh_verified:false,catalog_changed:false}}}});
    }
    if (route.request().method()==='POST' && urlPath===path+'/refresh') {
      expect(route.request().postDataJSON()).toEqual(bothRevisions);
      return route.fulfill({json:{success:true,data:{catalog}}}); // Idempotent receipt, unchanged revision.
    }
    throw new Error('Unexpected account catalog request: '+urlPath);
  });
  await page.goto('/model-manage?tab=review&account='+account.id);
  await page.locator('details.mr-legacy > summary').click();
  await page.getByRole('button',{name:'模型草稿',exact:true}).click();
  const panel=page.getByRole('region',{name:'模型草稿',exact:true});
  await expect(panel.getByLabel('同步方式')).toHaveValue('refresh');
  // Dev StrictMode can remount the outer account list. Guard every catalog call, not the list bootstrap count.
  const catalogCalls = () => calls.filter(call => call !== 'GET '+base && call !== 'GET /api/plugins/account-catalog');
  expect(calls).toContain('GET '+base);
  expect(catalogCalls()).toEqual(['GET '+path]);
  await panel.getByRole('button',{name:'只读检查模型'}).click();
  await expect(panel.getByText('declared-only',{exact:true})).toBeVisible();
  await expect(panel.getByLabel('模型标识（每行一个）')).toHaveValue('upstream-a');
  await expect(panel.getByLabel('模型别名绑定（每行：公开别名 => 模型标识）')).toHaveValue('public-a => upstream-a');
  const confirm=panel.getByRole('checkbox',{name:/从此账号同步/});
  await confirm.check();
  await panel.getByLabel('同步方式').selectOption('sync');
  await expect(confirm).not.toBeChecked();
  await expect(panel.getByRole('button',{name:'同步此账号的模型'})).toBeDisabled();
  await panel.getByLabel('同步方式').selectOption('refresh');await confirm.check();
  await panel.getByRole('button',{name:'从远端刷新草稿'}).click();
  await expect(panel.getByText('已同步此账号的上游模型，请核对草稿。')).toBeVisible();
  expect(catalogCalls()).toEqual(['GET '+path,'POST '+path+'/inspect','POST '+path+'/refresh']);
  expect(pageErrors).toEqual([]);
});
