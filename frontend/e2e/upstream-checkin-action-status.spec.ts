import { expect, loginAsAdmin, loginAsUser, test } from './fixtures';

const base = '/api/plugins/checkins';
const id = '00000000-0000-4000-8000-000000000001';
const account = (account_id:string) => ({
  account_id, account_revision:1, account_active:true, plugin_id:'status-fixture', plugin_version:'1',
  package_digest:'a'.repeat(64), capability:{state:'unknown',reason:'provider_info_not_recorded',method:null},
  plan:{cron:'0 8 * * *',timezone:'UTC',auto_enabled:false,revision:0,exists:false,updated_utc_ms:null},
  latest:null,history_count:0,
});

test('account action status opens on demand, shows local evidence and never writes or fans out',async({page,pageErrors})=>{
  await loginAsAdmin(page,{sessions:[]});
  const path = base+'/accounts/'+id;
  const reads:string[]=[], writes:string[]=[];
  await page.route('**'+base+'**',route=>{
    const req=route.request(), pathname=new URL(req.url()).pathname;
    if(req.method()!=='GET'){ writes.push(pathname); return route.fulfill({status:405}); }
    if(pathname===base)return route.fulfill({json:{success:true,data:{
      mode:'admin_upstream_checkin',accounts:[account(id),account(id.replace(/1$/,'2'))],
      host_available:false,customer_checkin_separate:true}}});
    if(pathname===path)return route.fulfill({json:{success:true,data:{account:account(id),history:[]}}});
    if(pathname.endsWith('/activity-capability')){
      reads.push(pathname);
      return route.fulfill({json:{success:true,data:{account_id:id,account_active:true,plugin_id:'status-fixture',plugin_version:'1',
        archive_sha256:'a'.repeat(64),mode:'read_only_provider_activity_reference',customer_checkin_separate:true,
        actions:{daily:{manual_preview:'already_claimed',capability_evidence:'admin_recorded',schedule_configuration:'configured_disabled'},
        independent_activity:{reference_evidence:'reference_only',execution:'not_implemented'},
        reward_claim:{manual:'not_implemented',schedule:'not_implemented'}}}}});
    }
    return route.fallback();
  });
  await page.goto('/channels/checkins');
  await page.getByRole('link',{name:'status-fixture · '+id,exact:true}).click();
  const open=page.getByRole('button',{name:'账号操作状态（只读）'});
  await expect(open).toBeVisible();
  await expect(page.getByText('尚未确认插件是否支持签到。',{exact:true})).toBeVisible();
  expect(reads).toEqual([]);
  await open.click();
  const panel=page.getByRole('region',{name:'账号操作状态（只读）'});
  await expect(panel.getByText('当日已有记录，不代表已签到成功')).toBeVisible();
  await expect(panel.getByText('已配置，未启用')).toBeVisible();
  await expect(panel.getByText('未接入',{exact:true})).toHaveCount(3);
  await expect(panel.getByRole('button')).toHaveCount(1);
  expect(reads).toEqual([path+'/activity-capability']);
  expect(writes).toEqual([]);
  expect(pageErrors,pageErrors.join('\n')).toEqual([]);
});

test('an ordinary customer cannot open the administrator action view',async({page})=>{
  await loginAsUser(page);
  const calls:string[]=[];
  page.on('request',req=>{if(new URL(req.url()).pathname.startsWith(base))calls.push(req.method());});
  await page.goto('/channels/checkins?account='+id);
  await expect(page.getByRole('heading',{name:'无权访问'})).toBeVisible();
  await expect(page.getByRole('button',{name:'账号操作状态（只读）'})).toHaveCount(0);
  expect(calls).toEqual([]);
});
