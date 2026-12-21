import { test, expect, loginAsAdmin } from './fixtures';

test('插件渠道：键盘预演仅草稿、最后线路警告、冲突后不重放', async ({page, pageErrors}) => {
  const id = '00000000-0000-4000-8000-000000000001';
  let routeVersion = 3;
  const account = {account_id:id,role:'primary',priority:0,weight:1,available:true,account_status:'pre_enrolled',reason:null};
  const candidate = {public_model:'alpha',model_id:'source/alpha',account_id:id,plugin_id:'demo',plugin_version:'1.0.0',channel_id:'ab',channel_name:'Test',role:'primary',eligible:true,reason:'eligible'};
  const previews: Record<string, unknown>[] = [], writes: Record<string, unknown>[] = [];
  await loginAsAdmin(page);
  await page.route('**/api/plugins/route-network', r => r.fulfill({json:{success:true,data:{network:{
    route_version:routeVersion,runner_ready:true,channels:[{channel_id:'ab',name:'Test',mode:'ordinary',revision:1,accounts:[account]}],
    models:[{public_model:'alpha',candidates:[candidate]}]
  }}}}));
  await page.route('**/api/plugins/accounts/pre-enrollments',r=>r.fulfill({json:{success:true,data:{accounts:[]}}}));
  await page.route('**/api/plugins/route-channels/ab/preview',r=>{
    expect(r.request().method()).toBe('POST');
    previews.push(r.request().postDataJSON());
    return r.fulfill({json:{success:true,data:{impact:{kind:'draft_impact',scope:'plugin_routes_only',channel_id:'ab',
      base_channel_revision:1,base_route_version:routeVersion,impact_token:'a'.repeat(64),changed_models:[
        {public_model:'alpha',before_eligible_count:1,after_eligible_count:0,lost_last_eligible_plugin_route:true,
        candidates:[{...candidate,eligible:false,reason:'channel_account_disabled'}]}
      ]}}}});
  });
  await page.route('**/api/plugins/route-channels/ab',r=>{
    expect(r.request().method()).toBe('PUT'); writes.push(r.request().postDataJSON()); routeVersion=4;
    return r.fulfill({status:409,json:{success:false}});
  });
  await page.goto('/model-manage?tab=review&model=alpha&account='+id);
  await page.locator('details.mr-legacy > summary').click();
  await page.getByRole('button',{name:'路由网络',exact:true}).click();
  await page.getByRole('link',{name:'编辑该渠道',exact:true}).click();
  await expect(page).toHaveURL(new RegExp('/routing.*account='+id+'.*model=alpha.*channel=ab'));
  await expect(page.getByLabel('渠道名称')).toHaveValue('Test');
  await page.getByLabel('启用',{exact:true}).uncheck();
  await page.getByRole('button',{name:'预演草稿影响'}).press('Enter');
  const review = page.getByRole('region',{name:'草稿影响'});
  await expect(review.getByText('将失去最后一条可用插件线路')).toBeVisible();
  await expect(review.getByText('channel_account_disabled')).toBeVisible();
  await expect(page.getByRole('heading',{name:'可参与路由 (1)'})).toBeVisible();
  expect(previews).toHaveLength(1); expect(writes).toHaveLength(0);
  await review.getByRole('button',{name:'确认并保存草稿'}).press('Enter');
  await expect(page.getByText('配置已变化。请重新读取，再预演修改。')).toBeVisible();
  expect(writes).toEqual([{...previews[0],expected_impact_token:'a'.repeat(64)}]);
  await expect(page.getByRole('button',{name:'确认并保存草稿'})).toHaveCount(0);
  await page.getByRole('button',{name:'放弃草稿并重新读取'}).click();
  await expect(page.getByText(/路由快照版本 4/)).toBeVisible();
  expect(writes).toHaveLength(1);
  // Chromium reports the deliberately mocked 409 as one console resource error.
  // Still fail on any additional page or console error.
  expect(pageErrors).toEqual(['console: Failed to load resource: the server responded with a status of 409 (Conflict)']);
});
