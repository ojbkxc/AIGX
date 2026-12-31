import { expect, loginAsAdmin, test } from './fixtures';

const root = '/api/plugins/provider-accounts';
const accountId = '00000000-0000-4000-8000-000000000016';
const provider = 'example-provider';
const lock = { id: 'fixture-provider', version: '1.0.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: 'a'.repeat(64), archive_sha256: 'b'.repeat(64), archive_bytes: 123 };

test('account menu: browse without writes, refresh expiry and confirm deletion of one selected row', async ({ page, isMobile }) => {
  await loginAsAdmin(page);
  const writes: string[] = [];
  let sharedReads = 0;
  let listFailure = 0;
  let expectAction = false;
  let deleted = false;
  const fixtureAccounts = () => [provider, 'second-provider', 'third-provider'].map((provider, index) => {
    const id = accountId.slice(0, -1) + String(6 + index);
    return {
      id, provider, label: 'receipt-account-' + index, tenant_id: 'default', channel_id: 'channel-fixture', source_lock: lock,
      revision: 1, generation: 1, status: 'pending_login',
      credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
      dispatch: { eligible: false, reason: 'login_pending', tenant_id: 'default', account_id: id,
        channel_id: 'channel-fixture', provider, generation: 1 },
      ...(index === 0 ? { latest_auth_session_failure: 'login' } : {}),
      login_session: null, created_at_ms: 10, updated_at_ms: 10,
    };
  });
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?(?:\?.*)?$/, async route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() !== 'GET') {
      writes.push(req.method() + ' ' + path);
      if (expectAction && req.method() === 'POST' && path === root + '/refresh-expiring') {
        expect(req.postDataJSON()).toEqual({});
        return route.fulfill({ json: { success: true, data: {
          candidates: 1, refreshed: 0, failed: 1, window_ms: 86400000,
          results: [{ id: accountId, ok: false, error: 'fixture_refresh_failed' }],
        } } });
      }
      if (expectAction && req.method() === 'DELETE' && path === root + '/' + accountId) {
        expect(req.postDataJSON()).toEqual({ expected_revision: 1 });
        const account = fixtureAccounts()[0];
        deleted = true;
        return route.fulfill({ json: { success: true, data: { account } } });
      }
      return route.fulfill({ status: 405, json: { success: false } });
    }
    if (path === root) {
      if (listFailure) return route.fulfill({ status: listFailure, json: { success: false } });
      const accounts = fixtureAccounts().filter(account => !deleted || account.id !== accountId);
      return route.fulfill({ json: { success: true, data: { accounts } } });
    }
    if (path === root + '/' + accountId + '/shared-connection') {
      sharedReads += 1;
      return route.fulfill({json:{success:true,data:{
        account_id:accountId, tenant_id:'default', provider, channel_id:'channel-fixture',
        revision:sharedReads === 1 ? 1 : 2, generation:1, tenant_bound_accounts:1,
        connection:{ origin:'https://fixture.invalid', declared_protocol:'responses', configured_headers:2,
          configured_body_fields:0, body_mode:'default' },
      }}});
    }
    if (path === root + '/create-options') return route.fulfill({ json: { success: true, data: { providers: [] } } });
    // 账号页首屏并发读取的三个新接口（连接数 / 用量快照 / 自定义分组）：按真实契约给空读数。
    if (path === root + '/connections') return route.fulfill({ json: { success: true, data: { connections: [] } } });
    if (path === root + '/usage/snapshot') return route.fulfill({ json: { success: true, data: { at: null, results: [] } } });
    if (path === root + '/groups') return route.fulfill({ json: { success: true, data: { groups: [] } } });
    return route.fulfill({ status: 404, json: { success: false } });
  });
  await page.goto('/plugins');
  const accountTab = page.getByRole('navigation', { name: '插件工作台' }).getByRole('link', { name: '账号', exact: true });
  await accountTab.click();
  await expect(accountTab).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(/\/channels\?tab=provider-accounts$/);
  const accounts = page.getByRole('region', { name: '账号', exact: true });
  const band = accounts.getByRole('button', { name: '折叠 ' + provider, exact: true });
  await expect(band).toHaveAttribute('aria-expanded', 'true');
  const rowName = accounts.getByText('receipt-account-0', {exact:true});
  await expect(rowName).toBeVisible();
  await accounts.locator(`[data-account-id="${accountId}"]`).getByRole('button',{name:'设置',exact:true}).click();
  const settings = page.getByRole('dialog');
  await settings.getByRole('tab',{name:'提供商'}).click();
  const shared = settings.getByRole('region',{name:'供应渠道'});
  await expect(shared.getByRole('link',{name:'管理供应商'})).toHaveCount(0);
  expect(sharedReads).toBe(0);
  await shared.getByRole('button',{name:'读取配置'}).click();
  await expect(shared.getByText('https://fixture.invalid')).toBeVisible();
  await expect(shared.getByText('OpenAI Responses')).toBeVisible();
  await expect(shared.getByRole('link',{name:'管理供应商'})).toHaveAttribute('href','/channels?channel_id=channel-fixture');
  await shared.getByRole('button',{name:'读取配置'}).click();
  await expect(shared.getByText('加载失败')).toBeVisible();
  await expect(shared.getByRole('link',{name:'管理供应商'})).toHaveCount(0);
  await expect(shared.getByText('https://fixture.invalid')).toHaveCount(0);
  expect(sharedReads).toBe(2);
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  const hideNames = accounts.getByRole('button', {name:'隐藏列表账号名'});
  await hideNames.click();
  await expect(rowName).toHaveCount(0);
  await page.reload();
  const showNames = accounts.getByRole('button', {name:'显示列表账号名'});
  await expect(showNames).toHaveAttribute('aria-pressed', 'true');
  await expect(rowName).toHaveCount(0);
  const batchBar = accounts.getByRole('group', { name: '批量操作', exact: true });
  await batchBar.getByRole('checkbox', { name: '选择全部筛选结果' }).check();
  await batchBar.getByRole('button', { name: '批量操作', exact: true }).click();
  const batch = page.getByRole('dialog', { name: /批量操作/ });
  for (const label of ['修改代理', '查询设置', '限制器', '并发上限']) {
    await batch.getByRole('button', { name: label, exact: true }).click();
    await expect(batch.getByRole('button', { name: '预览变更' })).toBeVisible();
    expect(await batch.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  }
  await batch.getByRole('spinbutton', { name: '并发上限数值' }).fill('9');
  await batch.getByRole('button', { name: '预览变更' }).click();
  await expect(batch.getByRole('button', { name: '确认修改 3 个账号' })).toBeEnabled();
  await expect(batch).not.toContainText('receipt-account-');
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    expect(await batch.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  }
  await batch.getByRole('textbox', { name: '搜索账号' }).fill('#2');
  await expect(batch.getByRole('button', { name: /确认修改/ })).toHaveCount(0);
  await batch.getByRole('button', { name: '预览变更' }).click();
  await expect(batch.getByRole('button', { name: '确认修改 1 个账号' })).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(batch).toHaveCount(0);
  await batchBar.getByRole('button', { name: '取消选择', exact: true }).click();
  expect(writes).toEqual([]);
  await showNames.click();
  await expect(rowName).toBeVisible();
  await band.focus();
  await band.press('Enter');
  const reopen = accounts.getByRole('button', { name: '展开 ' + provider, exact: true });
  await expect(reopen).toHaveAttribute('aria-expanded', 'false');
  await reopen.press('Space');
  await expect(band).toHaveAttribute('aria-expanded', 'true');

  if (isMobile) await accounts.getByRole('button', { name: '筛选', exact: true }).click();
  const status = (isMobile ? page.getByRole('dialog') : accounts).getByRole('group', { name: '按状态筛选' });
  await status.getByRole('button', { name: '最近认证会话失败', exact: true }).click();
  await expect(accounts.locator('[data-account-id]')).toHaveCount(1);
  await expect(accounts.locator('[data-account-id]')).toHaveAttribute('data-account-id', accountId);
  await expect(accounts.getByText('最近登录会话失败', { exact: true })).toHaveCount(1);
  await status.getByRole('button', { name: '全部', exact: true }).click();
  if (isMobile) await page.getByRole('dialog').getByRole('button', { name: '完成' }).click();
  await expect(accounts.locator('[data-account-id]')).toHaveCount(3);

  if (isMobile) {
    await expect(accounts.getByRole('table')).toHaveCount(0);
    const card = accounts.locator('article[data-account-id="' + accountId + '"]');
    await expect(card.getByRole('button', { name: '设置', exact: true })).toBeVisible();
    const fit = await card.evaluate(element => {
      const rect = element.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= document.documentElement.clientWidth + 1;
    });
    expect(fit).toBe(true);
    const filter = accounts.getByRole('button', { name: '筛选', exact: true });
    await filter.click();
    const sheet = page.getByRole('dialog', { name: '筛选账号' });
    const checkbox = sheet.getByRole('checkbox', { name: new RegExp(provider) });
    await checkbox.check();
    await sheet.getByRole('checkbox', { name: /second-provider/ }).check();
    await sheet.getByRole('button', { name: '完成' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(card).toBeVisible();
    await expect(accounts.getByRole('article')).toHaveCount(2);
    await accounts.getByRole('button', { name: /筛选.*1/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: '重置' }).click();
    await expect(page.getByRole('dialog').getByRole('checkbox', { checked: true })).toHaveCount(0);
    // All three accounts have no credential expiry or numeric balance observation.
    // Combining facets and resetting is local-only, including the empty-list case.
    await sheet.getByRole('combobox', { name: '凭据有效期' }).selectOption('soon');
    await sheet.getByRole('combobox', { name: '余额读数' }).selectOption('observed');
    await sheet.getByRole('button', { name: '完成' }).click();
    await expect(accounts.getByText('没有匹配的账号')).toBeVisible();
    await accounts.getByRole('button', { name: /筛选.*2/ }).click();
    await sheet.getByRole('combobox', { name: '凭据有效期' }).selectOption('no_date');
    await sheet.getByRole('combobox', { name: '余额读数' }).selectOption('no_reading');
    await sheet.getByRole('button', { name: '完成' }).click();
    await expect(accounts.getByRole('article')).toHaveCount(3);
    await accounts.getByRole('button', { name: /筛选.*2/ }).click();
    await sheet.getByRole('button', { name: '重置' }).click();
    await expect(sheet.getByRole('combobox', { name: '凭据有效期' })).toHaveValue('all');
    await expect(sheet.getByRole('combobox', { name: '余额读数' })).toHaveValue('all');
    await page.getByRole('dialog').getByRole('button', { name: '完成' }).click();
  } else {
    await expect(accounts.getByRole('table')).toBeVisible();
  }
  const search = accounts.getByRole('textbox', { name: '搜索账号' });
  await search.fill('nonexistent-fixture');
  // 桌面空态「当前筛选条件下没有账号」，移动端复用 AccountMobileEmpty「没有匹配的账号」。
  await expect(accounts.getByText(/当前筛选条件下没有账号|没有匹配的账号/)).toBeVisible();
  await search.fill('');
  await expect(band).toBeVisible();
  const more = accounts.getByRole('button',{name:'更多操作'}).last();
  await more.click();
  const rowMenu = page.getByRole('menu',{name:'更多操作'});
  await expect(rowMenu).toBeVisible();
  const remove = rowMenu.getByRole('menuitem',{name:'删除'});
  await remove.scrollIntoViewIfNeeded();
  const exposed = await remove.evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint((r.left+r.right)/2, (r.top+r.bottom)/2));
  });
  expect(exposed).toBe(true);
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();

  const add = accounts.getByRole('button', { name: '添加账号', exact: true });
  await add.focus();
  await add.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  await dialog.getByRole('button', { name: '取消' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(add).toBeFocused();
  listFailure = 502;
  await accounts.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(accounts.getByRole('alert')).toContainText('刷新失败，显示上次数据');
  await expect(accounts.getByRole('list', { name: '账号' })).toContainText('receipt-account-0');
  await expect(accounts.locator('[inert] [data-account-id]').first()).toBeVisible();
  await expect(add).toHaveCount(0);
  listFailure = 0;
  await accounts.getByRole('button', { name: '重试' }).click();
  await expect(accounts.getByRole('alert')).toHaveCount(0);
  await expect(rowName).toBeVisible();
  await expect(add).toBeEnabled();
  expect(writes).toEqual([]);

  // Run writes only after checking all browse/dismiss paths stayed read-only.
  expectAction = true;
  await accounts.getByRole('button', { name: '刷新临期令牌', exact: true }).click();
  await expect(accounts.locator('.pa-notice')).toContainText('刷新临期令牌完成：成功 0 个，失败 1 个。');
  const scopedMore = accounts.locator('[data-account-id="' + accountId + '"]').getByRole('button', { name: '更多操作' });
  const openDelete = async () => {
    await scopedMore.click();
    await page.getByRole('menuitem', { name: '删除' }).click();
    const dlg = page.getByRole('dialog').filter({ hasText: '删除后账号记录与凭据一并销毁' });
    await expect(dlg).toContainText(accountId);
    await expect(dlg).toContainText('receipt-account-0');
    return dlg;
  };
  const first = await openDelete();
  await first.getByRole('button', { name: '取消' }).click();
  await expect(rowName).toBeVisible();
  expect(writes).toEqual(['POST ' + root + '/refresh-expiring']);
  const second = await openDelete();
  await second.getByRole('button', { name: '确认删除' }).click();
  await expect(accounts.locator('.pa-notice')).toContainText('账号已删除。');
  await expect(accounts.locator('[data-account-id]')).toHaveCount(2);
  await expect(rowName).toHaveCount(0);
  await expect(accounts.getByText('receipt-account-1', { exact: true })).toBeVisible();
  expect(writes).toEqual(['POST ' + root + '/refresh-expiring', 'DELETE ' + root + '/' + accountId]);
});

test('account menu: explicitly reads local RPM and retries only confirmed balance failures', async ({ page, isMobile }) => {
  await loginAsAdmin(page);
  const ids = [1,2,3].map(n => accountId.slice(0,-1)+n);
  let bulk = 0; const rpm:string[] = []; const retry:string[] = []; const writes:string[] = [];
  const rows=ids.map((id,i)=>({ id,provider,tenant_id:'default',source_lock:lock,revision:1,generation:1,
    pre_enroll_account_id:accountId.slice(0,-2)+'4'+i, label:'usage-account-'+i,status:'active',
    credential:{present:true,version:1,updated_at_ms:1,expires_at_ms:null},
    dispatch:{eligible:true,reason:'eligible',tenant_id:'default',account_id:id,provider,generation:1},
    login_session:null,created_at_ms:1,updated_at_ms:1,
  }));
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?(?:\?.*)?$/,async route=>{
    const path=new URL(route.request().url()).pathname;
    const data=(value:unknown)=>route.fulfill({json:{success:true,data:value}});
    if(route.request().method()!=='GET') { writes.push(path);return route.fulfill({status:405}); }
    if(path===root)return data({accounts:rows});
    if(path===root+'/connections')return data({connections:[]});
    if(path===root+'/groups')return data({groups:[]});
    if(path===root+'/usage/snapshot')return data({at:null,results:[]});
    if(path===root+'/usage'){bulk++;return data({supported:true,results:[
      {account_id:ids[0],provider,supported:true,usage:{balance:2}},
      {account_id:ids[1],provider,supported:false,reason:'timeout'},
      {account_id:ids[2],provider,supported:false,reason:'provider_usage_query_unsupported'},
    ]});}
    const id=ids.find(k=>path===root+'/'+k+'/rpm-policy' || path===root+'/'+k+'/usage');
    if(id && path.endsWith('/rpm-policy')){
      rpm.push(id);return data({account_id:id,scope:'native_plugin_conversation_attempts',window_ms:60000,
        external_executor_when_enabled:'blocked',waiting_supported:false,policy_revision:2,max_rpm:2,
        storage_supports_enable:true,window_observation:id===ids[2]?null:{checked_at_ms:Date.now(),counted_attempts:id===ids[1]?2:1}});
    }
    if(id && path.endsWith('/usage')){retry.push(id);return data({account_id:id,provider,supported:true,usage:{balance:7}});}
    return route.fulfill({status:404,json:{success:false}});
  });
  await page.goto('/plugins');
  await page.getByRole('navigation',{name:'插件工作台'}).getByRole('link',{name:'账号',exact:true}).click();
  const region=page.getByRole('region',{name:'账号',exact:true}), rowsInView=region.locator('[data-account-id]');
  await expect(rowsInView).toHaveCount(3);
  await region.getByRole('button',{name:'查询余额',exact:true}).click();
  const sheet=page.getByRole('dialog',{name:'筛选账号'});
  if(isMobile)await region.getByRole('button',{name:'筛选',exact:true}).click();
  const controls=isMobile?sheet:region;
  const rpmSelect=controls.getByRole('combobox',{name:/原生 RPM 读数/});
  await controls.getByRole('button',{name:'读取筛选范围的 RPM'}).click();
  await expect.poll(()=>rpm.length).toBe(3);
  await rpmSelect.selectOption('reached');await expect(rowsInView).toHaveCount(1);
  await expect(rowsInView).toHaveAttribute('data-account-id',ids[1]);
  await rpmSelect.selectOption('unknown');await expect(rowsInView).toHaveAttribute('data-account-id',ids[2]);
  await rpmSelect.selectOption('all');await controls.getByRole('checkbox',{name:/仅看本轮余额查询失败的账号/}).check();
  if(isMobile)await sheet.getByRole('button',{name:'完成'}).click();
  await expect(rowsInView).toHaveCount(1);await expect(rowsInView).toHaveAttribute('data-account-id',ids[1]);
  expect(retry).toEqual([]);
  await region.getByRole('button',{name:/只重查已确认失败的账号/}).click();
  await expect(rowsInView).toHaveCount(0);
  expect(retry).toEqual([ids[1]]);expect(bulk).toBe(1);expect(rpm).toEqual(ids);expect(writes).toEqual([]);
});
