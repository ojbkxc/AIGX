import { expect, loginAsAdmin, test } from './fixtures';

test('admin calendar window saves only after opt-in and displays the stored time without implying success', async ({page,pageErrors}) => {
  await loginAsAdmin(page,{sessions:[]});
  const account_id='00000000-0000-4000-8000-000000000001';
  const base='/api/plugins/checkins';
  const path=base+'/accounts/'+account_id;
  let revision=3, puts=0, gets=0;
  const row=()=>({account_id,account_revision:1,account_active:true,plugin_id:'calendar-fixture',plugin_version:'1',
    package_digest:'a'.repeat(64),capability:{state:'supported',reason:'provider_declares_checkin',method:'checkin.claim'},
    plan:{cron:'0 8 * * *',timezone:'America/New_York',auto_enabled:false,revision,exists:true,updated_utc_ms:null},latest:null,history_count:0});
  await page.route('**'+base,route=>route.fulfill({json:{success:true,data:{
    mode:'admin_upstream_checkin',accounts:[row()],host_available:true,customer_checkin_separate:true}}}));
  await page.route('**'+path,route=>route.fulfill({json:{success:true,data:{account:row(),history:[]}}}));
  await page.route('**'+path+'/calendar-window',route=>{
    if(route.request().method()==='PUT'){
      expect(route.request().postDataJSON()).toEqual({expected_account_revision:1,expected_plan_revision:3,enabled:true,
        timezone:'America/New_York',window:{start_minute:480,end_minute:540}});
      puts++;revision++;
    }else gets++;
    return route.fulfill({json:{success:true,data:{mode:'fixed_local_calendar_window',catch_up:false,rolling_windows_supported:false,
      status:puts?'planned':'no_current_window',calendar:puts?{schema:1,enabled:true,plan_revision:revision,authority_revision:2,
        timezone:'America/New_York',window:{start_minute:480,end_minute:540},
        next:{local_date:'2026-12-20',at_utc_ms:Date.parse('2026-12-20T13:15:00Z')},
      }:null}}});
  });
  await page.goto('/channels/checkins?account='+account_id);
  const open=page.getByRole('button',{name:'每日签到时段',exact:true});
  await expect(open).toBeVisible();
  expect([gets,puts]).toEqual([0,0]);
  await open.click();
  const confirm=page.getByRole('button',{name:'保存并启用签到时段'});
  await expect(confirm).toBeDisabled();
  expect([gets,puts]).toEqual([1,0]);
  await page.getByRole('checkbox',{name:'确认按所选时段自动签到'}).check();
  await confirm.click();
  await expect(page.getByText('已保存的下次执行时间（不代表签到成功）')).toBeVisible();
  await expect(page.locator('time[datetime="2026-12-20T13:15:00.000Z"]')).toBeVisible();
  expect(puts).toBe(1);
  expect(pageErrors,pageErrors.join('\n')).toEqual([]);
});
