import { test, expect, loginAsAdmin } from './fixtures';

test('插件渠道恢复：归档不是现状，明确预演后才确认成新版本',async ({page,pageErrors})=>{
  await loginAsAdmin(page);
  const account={account_id:'00000000-0000-4000-8000-000000000001',role:'primary',priority:1,weight:1,available:true};
  const channel={channel_id:'archived',name:'Test',mode:'ordinary',revision:3,accounts:[]};
  const network={route_version:7,runner_ready:true,channels:[channel],models:[]};
  const restored={...network,route_version:8,channels:[{...channel,name:'Old',revision:4}]};
  let writes=0;
  await page.route('**/api/plugins/route-network',r=>r.fulfill({json:{success:true,data:{network}}}));
  await page.route('**/api/plugins/accounts/pre-enrollments',r=>r.fulfill({json:{success:true,data:{accounts:[]}}}));
  await page.route('**/api/plugins/route-channels/archived/history',r=>r.fulfill({json:{success:true,data:{history:{
    channel_id:'archived',current_revision:3,route_version:7,retention:8,revisions:[{...channel,name:'Old',revision:2,accounts:[account]}]
  }}}}));
  const draft={expected_revision:3,expected_route_version:7,target_revision:2};
  await page.route('**/api/plugins/route-channels/archived/rollback/preview',r=>{
    expect(r.request().postDataJSON()).toEqual(draft);
    return r.fulfill({json:{success:true,data:{impact:{kind:'rollback_impact',scope:'plugin_routes_only',channel_id:'archived',
      base_channel_revision:3,base_route_version:7,restored_from_revision:2,impact_token:'a'.repeat(64),changed_models:[],
      forced_unavailable:[{account_id:account.account_id,reason:'no_current_publication'}]
    }}}});
  });
  await page.route('**/api/plugins/route-channels/archived/rollback',r=>{
    writes++; expect(r.request().postDataJSON()).toEqual({...draft,expected_impact_token:'a'.repeat(64)});
    return r.fulfill({json:{success:true,data:{network:restored}}});
  });
  await page.goto('/routing?tab=plugins');
  await page.getByRole('button',{name:'版本记录',exact:true}).press('Enter');
  const history=page.getByRole('region',{name:'渠道版本记录'});
  await history.getByLabel('选择历史版本').selectOption('2');
  await history.getByRole('button',{name:'预演恢复影响'}).press('Enter');
  await expect(history.getByText(/当前没有有效模型发布/)).toBeVisible();
  expect(writes).toBe(0);
  await history.getByRole('button',{name:'确认恢复并创建新版本'}).press('Enter');
  await expect(page.getByText('渠道已恢复为新版本。')).toBeVisible();
  await expect(page.getByText(/路由快照版本 8/)).toBeVisible();
  expect(writes).toBe(1);
  expect(pageErrors).toEqual([]);
});
