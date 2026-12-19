import { expect, loginAsAdmin, test } from './fixtures';

// UI contract fixture: never downloads or executes an official package.
test('管理员明确复核暂存原包，过期审批不重放或安装',async({page,pageErrors})=>{
  await loginAsAdmin(page);
  const h=(s:string)=>s.repeat(64), flags={install_approved:false,runtime_authorized:false};
  const artifact={target:'task-script',version:'1.2.3',size:16,sha256:h('c')};
  const candidate={plugin_id:'qa-task',version:artifact.version,release_ref:'release-1',archive_sha256:artifact.sha256,expected_source_revision:2,expected_snapshot_revision:4,expected_catalog_sha256:h('b')};
  const binding={format:'a2a_task_publisher_bound_v1',source_id:'official',source_revision:2,snapshot_revision:4,catalog_sha256:h('b'),plugin_id:'qa-task',
    version:artifact.version,release_ref:'release-1',archive_sha256:artifact.sha256,archive_bytes:16,module_sha256:h('d'),module_bytes:8,permissions_sha256:h('e'),publisher_key_id:'publisher',publisher_key_sha256:h('f')};
  const entry={id:'qa-task',name:'QA Task',family:'scheduled_task',enabled:true,status:'listed_only',require_signed:true,
    releases:[{release_ref:'release-1',prerelease:false,official_task_delivery:true,artifact}]};
  const source={id:'official',url:'https://cdn.agent2api.dev/agent2api/feeds/plugins/catalog.json',signature_format:'a2a_task_v1',revision:2,trusted_keys:[{key_id:'publisher',public_key:h('a')}],
    snapshot:{revision:4,source_revision:2,schema_version:1,catalog_sha256:h('b'),entries:[],omitted_entries:0,fetched_at_utc_ms:1,official_task_transport:true,
      upstream_discovery:{feed_kind:'official',packages:[entry]}}};
  const review={mode:'official_a2a_task_custody_review_read_only',...flags,approval_issued:false,review:{stage_sha256:h('9'),staged:{binding},approval_revision:0,
    permissions:{domains:['qa.example.test'],requires:[],origins:[],helpers:[],additional_fields:[],roots:{},notify:false,captcha:false,uninspected_permission_fields:0}}};
  const envelope=(data:unknown)=>({success:true,data});
  const writes:string[]=[],responses:unknown[]=[];
  page.on('request',r=>{if(r.method()!=='GET' && new URL(r.url()).pathname.startsWith('/api/plugins/'))writes.push(new URL(r.url()).pathname);});
  await page.route('**/api/plugins/sources',r=>r.fulfill({json:envelope({mode:'plugin_source_configuration',...flags,sources:[source]})}));
  await page.route('**/api/plugins/installs',r=>r.fulfill({json:envelope({mode:'plugin_install_state',runner_attached:false,runtime_authorized:false,installs:[]})}));
  await page.route('**/api/plugins/installs/audit',r=>r.fulfill({json:envelope({mode:'plugin_center_audit',events:[]})}));
  await page.route('**/api/plugins/sources/official/upstream-task/approval-review',r=>{
    responses.push(r.request().postDataJSON());return r.fulfill({json:envelope(review)});
  });
  await page.route('**/api/plugins/sources/official/upstream-task/approve',r=>{
    responses.push(r.request().postDataJSON());return r.fulfill({status:409,json:{success:false}});
  });
  await page.goto('/settings?tab=about&section=settings-sec-maintenance');
  const center=page.getByRole('region',{name:'插件中心',exact:true});
  await center.getByRole('button',{name:'打开插件中心'}).click();
  await center.getByText('QA Task',{exact:true}).click();
  await center.getByRole('button',{name:'管理原包保管'}).click();
  const workspace=center.getByRole('region',{name:'官方任务原包保管'});
  await expect(workspace.getByRole('button',{name:'下载并验签'})).toBeVisible();
  expect(writes).toEqual([]);
  await workspace.getByRole('button',{name:'复核暂存权限'}).click();
  await expect(workspace.locator('.official-task-permissions').getByText('qa.example.test',{exact:false})).toBeVisible();
  const approve=workspace.getByRole('button',{name:'仅批准原包保管'});
  await expect(approve).toBeDisabled();
  await workspace.getByRole('checkbox').check();await approve.click();
  await expect(workspace.getByRole('alert')).toContainText('重新复核');
  await expect(approve).toHaveCount(0);
  expect(writes).toEqual(['approval-review','approve'].map(x=>'/api/plugins/sources/official/upstream-task/'+x));
  expect(responses).toEqual([candidate,{candidate,expected_stage_sha256:h('9'),expected_permissions_sha256:h('e'),expected_approval_revision:0,confirm_permissions:true}]);
  // The global fixture collects browser JS exceptions separately from intentionally refused HTTP responses.
  expect(pageErrors).toEqual(['console: Failed to load resource: the server responded with a status of 409 (Conflict)']);
});
