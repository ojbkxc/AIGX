import { test, expect, loginAsAdmin } from './fixtures';

test('上游批量签到只在明确确认后派发，并保留不确定结果', async ({page,pageErrors}) => {
  await loginAsAdmin(page,{sessions:[]});
  const account_id='00000000-0000-4000-8000-000000000001';
  const row={account_id,plugin_id:'checkin-browser-fixture',plugin_version:'1.0',account_active:true,account_revision:1,
    package_digest:'a'.repeat(64),capability:{state:'supported',reason:'provider_declares_checkin',method:'checkin.claim'},
    plan:{cron:'0 8 * * *',timezone:'UTC',auto_enabled:false,revision:0,exists:false,updated_utc_ms:null},
    latest:null,history_count:0};
  const fence={account_id,account_revision:1,account_generation:1,authority_revision:1,plan_revision:0,
    package_digest:row.package_digest,occurrence_day:'2026-12-19'};
  let previews=0, runs=0;
  await page.route('**/api/plugins/checkins', route=>route.fulfill({json:{success:true,data:{
    mode:'admin_upstream_checkin',accounts:[row],host_available:true,customer_checkin_separate:true}}}));
  await page.route('**/api/plugins/checkins/batch/preview',route=>{
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({accounts:[{account_id,excluded:false}]});
    previews++;return route.fulfill({json:{success:true,data:{mode:'manual_preview',results:[{account_id,outcome:'eligible',fence}]}}});
  });
  await page.route('**/api/plugins/checkins/batch/run', route=>{
    expect(route.request().postDataJSON()).toEqual({accounts:[{account_id,excluded:false,fence}]});
    runs++;return route.fulfill({json:{success:true,data:{mode:'manual_run',results:[{account_id,outcome:'unconfirmed',checked_in:false}]}}});
  });
  await page.goto('/channels/checkins');
  await page.getByRole('button',{name:'批量签到',exact:true}).click();
  await page.getByRole('checkbox',{name:'选择账号 '+account_id}).check();
  expect([previews,runs]).toEqual([0,0]);
  await page.getByRole('button',{name:'预检所选账号'}).click();
  const confirm=page.getByRole('button',{name:'确认执行签到 (1)'});
  await expect(confirm).toBeVisible();
  expect([previews,runs]).toEqual([1,0]);
  await confirm.click();
  await expect(page.getByText('结果待核对（不会自动补签）。',{exact:true})).toBeVisible();
  await expect(confirm).toHaveCount(0);
  expect([previews,runs]).toEqual([1,1]);
  expect(pageErrors,pageErrors.join('\n')).toEqual([]);
});
