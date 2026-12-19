import {expect,loginAsAdmin,test} from './fixtures';

test('admin history keeps the full server cursor and labels retained records on mobile and desktop',async({page,pageErrors})=>{
  await loginAsAdmin(page,{sessions:[]});
  const account_id='00000000-0000-4000-8000-000000000001',at_utc_ms=1797638400000;
  const rows=[{account_id,account_revision:1,account_active:true,plugin_id:'history-fixture',plugin_version:'1',
    package_digest:'a'.repeat(64),capability:{state:'supported',reason:'provider_declares_checkin',method:'checkin.claim'},
    plan:{cron:'0 8 * * *',timezone:'UTC',auto_enabled:false,revision:0,exists:false,updated_utc_ms:null},latest:null,history_count:2}];
  await page.route('**/api/plugins/checkins',route=>route.fulfill({json:{success:true,data:{mode:'admin_upstream_checkin',accounts:rows,
    host_available:true,customer_checkin_separate:true}}}));
  let pages=0;
  await page.route('**/api/plugins/checkins/history?*',route=>{
    expect(route.request().method()).toBe('GET');
    const q=new URL(route.request().url()).searchParams;
    expect(q.get('plugin_id')).toBe('history-fixture');
    pages++;
    if(pages===2){expect(q.get('before_account_id')).toBe(account_id);expect(q.get('before_utc_ms')).toBe(String(at_utc_ms));expect(q.get('before_seq')).toBe('2');}
    return route.fulfill({json:{success:true,data:{retained_per_account:200,
      next_cursor:pages===1?{before_account_id:account_id,before_utc_ms:at_utc_ms,before_seq:2}:null,
      events:[{current_plugin_id:'history-fixture',account_id,event:{seq:pages===1?2:1,at_utc_ms,trigger:'manual',
        occurrence_day:'2026-12-19',outcome:pages===1?'confirmed':'rejected'}}]}}});
  });
  await page.goto('/channels/checkins');
  await page.getByRole('link',{name:'签到记录',exact:true}).click();
  expect(pages).toBe(0);
  const history=page.getByRole('region',{name:'跨账号签到历史'});
  await history.getByLabel('插件',{exact:true}).selectOption('history-fixture');
  await history.getByRole('button',{name:'查询签到记录'}).click();
  await expect(history.getByText('每个账号最多保留 200 条记录。')).toBeVisible();
  await expect(history.getByRole('list').getByText('已确认签到成功',{exact:true})).toBeVisible();
  await history.getByRole('button',{name:'加载更多记录'}).click();
  await expect(history.getByRole('list').getByText('上游拒绝',{exact:true})).toBeVisible();
  await expect(history.getByRole('link',{name:/history-fixture/})).toHaveCount(2);
  expect(pages).toBe(2);
  expect(pageErrors,pageErrors.join('\n')).toEqual([]);
});
