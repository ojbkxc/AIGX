import { expect, loginAsAdmin, test } from './fixtures';

const accountRoot = '/api/plugins/provider-accounts';
const sha = 'a'.repeat(64);

const codeartsLock = {
  id: 'agent2api-wasm-codearts', version: '0.1.0', target: 'wasm32-unknown-unknown',
  catalog_sha256: sha, archive_sha256: sha, archive_bytes: 1024,
};
const preEnroll = {
  id: '00000000-0000-4000-8000-000000000031',
  instance_id: '00000000-0000-4000-8000-000000000032',
  revision: 1, status: 'pre_enrolled', source_lock: codeartsLock, runtime_authorized: false,
};
const mysteryLock = { ...codeartsLock, id: 'agent2api-wasm-mystery', version: '0.3.0' };
const existingId = '00000000-0000-4000-8000-000000000011';
const existingAccount = {
  id: existingId, tenant_id: 'default', channel_id: 'codearts-cn', provider: 'agent2api-wasm-codearts',
  source_lock: codeartsLock, revision: 1, generation: 1, status: 'active',
  credential: { present: true, version: 1, updated_at_ms: 1, expires_at_ms: null },
  dispatch: {
    eligible: true, reason: 'eligible', tenant_id: 'default', account_id: existingId,
    channel_id: 'codearts-cn', provider: 'agent2api-wasm-codearts', generation: 1,
  },
  login_session: null, created_at_ms: 1, updated_at_ms: 2,
};
const createdId = '00000000-0000-4000-8000-000000000012';
const createdAccount = {
  id: createdId, tenant_id: 'tenant-x', channel_id: 'codearts-cn', provider: 'agent2api-wasm-codearts',
  pre_enroll_account_id: preEnroll.id,
  source_lock: codeartsLock, revision: 1, generation: 1, status: 'pending_login',
  credential: { present: false, version: null, updated_at_ms: null, expires_at_ms: null },
  dispatch: {
    eligible: false, reason: 'login_pending', tenant_id: 'tenant-x', account_id: createdId,
    channel_id: 'codearts-cn', provider: 'agent2api-wasm-codearts', generation: 1,
  },
  login_session: null, created_at_ms: 2, updated_at_ms: 2,
};

test('add-account wizard shows provider icons, friendly label, header mark and keeps pre-enrollment when tenant changes', async ({ page }) => {
  await loginAsAdmin(page);
  const writes: Array<Record<string, unknown>> = [];
  const catalogWrites: Array<Record<string, unknown>> = [];
  let modelIds = ['fixture-model-a', 'fixture-model-b'];
  let catalogRevision = 1;
  const catalogPath = `/api/plugins/accounts/pre-enrollments/${preEnroll.id}/catalog`;
  await page.route('**'+catalogPath, route => {
    const request = route.request();
    if (request.method() === 'PUT') {
      const body = request.postDataJSON() as { expected_account_revision: number; expected_catalog_revision: number; model_ids: string[] };
      expect(body.expected_account_revision).toBe(1);
      expect(body.expected_catalog_revision).toBe(catalogRevision);
      catalogWrites.push(body);
      modelIds = body.model_ids; catalogRevision++;
    } else expect(request.method()).toBe('GET');
    return route.fulfill({ json: { success:true, data:{ catalog:{
      account_id:preEnroll.id, account_revision:1, catalog_revision:catalogRevision, source_lock:codeartsLock,
      state:'draft', published:false, model_ids:modelIds,
    } } } });
  });
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?(?:\?.*)?$/, route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path === accountRoot) {
      return route.fulfill({ json: { success: true, data: { accounts: writes.length ? [existingAccount,createdAccount] : [existingAccount] } } });
    }
    if (request.method() === 'GET' && path === `${accountRoot}/create-options`) {
      return route.fulfill({ json: { success: true, data: { providers: [
        {
          provider: 'agent2api-wasm-codearts', label: 'CodeArts', version: '0.1.0', family: 'agent',
          runtime_authorized: false, source_locks: [codeartsLock], pre_enrollments: [preEnroll],
        },
        {
          provider: 'agent2api-wasm-kiro', label: '', version: '0.2.0', family: 'agent',
          runtime_authorized: false, source_locks: [], pre_enrollments: [],
        },
        {
          provider: 'agent2api-wasm-mystery', label: '   ', version: '0.3.0', family: 'agent',
          runtime_authorized: false, source_locks: [mysteryLock], pre_enrollments: [],
        },
      ] } } });
    }
    if (request.method() === 'GET' && path === `${accountRoot}/${createdId}`) return route.fulfill({json:{success:true,data:{account:createdAccount}}});
    if (request.method() === 'GET' && path === `${accountRoot}/${createdId}/login-methods`) return route.fulfill({json:{success:true,data:{methods:[]}}});
    if (request.method() === 'POST' && path === accountRoot) {
      writes.push((request.postDataJSON() ?? {}) as Record<string, unknown>);
      return route.fulfill({ json: { success: true, data: { account: createdAccount } } });
    }
    return route.fulfill({ status: 404, json: { success: false } });
  });

  await page.goto('/plugins');
  await page.getByRole('navigation', {name:'插件工作台'}).getByRole('link',{name:'账号',exact:true}).click();
  // 账号页分组带：provider 图标 + 原文 provider 文本（不破坏现有文本断言）
  const band = page.getByRole('button', { name: '折叠 agent2api-wasm-codearts' });
  await expect(band).toBeVisible();
  await expect(band.locator('.pa-band-logo img')).toHaveAttribute('src', '/providers/codearts.png');
  await expect(band).toContainText('agent2api-wasm-codearts');

  await page.getByRole('button', { name: '添加账号', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();

  // 第 1 步卡片对齐 A2A：图标/首字母 + label 主标题 + 账号数 meta + ›（provider id/版本放在 title）
  const codearts = dialog.getByRole('button', { name: /CodeArts/ });
  await expect(codearts).toBeVisible();
  await expect(codearts.locator('.pa-card-logo img')).toHaveAttribute('src', '/providers/codearts.png');
  await expect(codearts.locator('.pa-card-name')).toHaveText('CodeArts');
  await expect(codearts.locator('.pa-card-sub')).toHaveCount(0);
  await expect(codearts).toHaveAttribute('title', /agent2api-wasm-codearts · 0\.1\.0/);
  await expect(codearts.locator('.pa-card-meta')).toContainText('1 个账号');
  await expect(codearts.locator('.pa-card-go')).toHaveText('›');
  const kiro = dialog.getByRole('button', { name: /agent2api-wasm-kiro/ });
  await expect(kiro).toBeDisabled();
  await expect(kiro.locator('.pa-card-name')).toHaveText('agent2api-wasm-kiro');
  await expect(kiro.locator('.pa-card-logo img')).toHaveAttribute('src', '/providers/kiro.svg');
  await expect(kiro.locator('.pa-card-meta')).toContainText('还没有账号');
  await expect(kiro.locator('.pa-card-meta')).toContainText('无已记录的原包来源');
  // 空/纯空白 label 回退 provider id + 首字母徽章；搜索能按 provider id 命中
  const mystery = dialog.getByRole('button', { name: /agent2api-wasm-mystery/ });
  await expect(mystery.locator('.pa-card-name')).toHaveText('agent2api-wasm-mystery');
  await expect(mystery.locator('.pa-card-logo')).toHaveText('A');
  const search = dialog.getByLabel('搜索提供商');
  await search.fill('mystery');
  await expect(dialog.getByRole('button', { name: /CodeArts/ })).toHaveCount(0);
  await expect(mystery).toBeVisible();
  await search.fill('');
  // 232px 卡片网格在窄屏也不横向溢出
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // 第 2 步：ProviderMark + 「添加 {name} 账号」标题（空 label 回退 provider id）
  await mystery.click();
  const mysteryHeading = dialog.getByRole('heading', { name: '添加 agent2api-wasm-mystery 账号' });
  await expect(mysteryHeading).toBeVisible();
  await expect(mysteryHeading.locator('.pa-head-mark')).toHaveText('A');
  await dialog.getByRole('button', { name: '更换提供商', exact: true }).click();

  await codearts.click();
  const heading = dialog.getByRole('heading', { name: '添加 CodeArts 账号' });
  await expect(heading).toBeVisible();
  await expect(heading.locator('.pa-head-mark img')).toHaveAttribute('src', '/providers/codearts.png');

  // 选预登记后修改租户：不得静默清空已选预登记
  const preSelect = dialog.getByLabel('模型目录预登记（可选）');
  await dialog.getByRole('tab', { name: '模型目录' }).click();
  await preSelect.selectOption(preEnroll.id);
  await dialog.getByRole('tab', { name: '基本设置' }).click();
  await dialog.getByLabel('租户标识（可选）').fill('tenant-x');
  await expect(preSelect).toHaveValue(preEnroll.id);

  await dialog.getByRole('button', { name: '创建账号', exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({
    provider: 'agent2api-wasm-codearts',
    source_lock: codeartsLock,
    pre_enroll_account_id: preEnroll.id,
    expected_pre_enroll_revision: 1,
    tenant_id: 'tenant-x',
  });
  await expect(page.getByText('账号已创建，尚未完成授权登录。').first()).toBeVisible();
  const activePane = dialog.getByRole('region', {name:'账号私有模型目录'});
  await dialog.getByRole('tab',{name:'模型目录'}).click();
  await expect(activePane.getByRole('checkbox',{name:'fixture-model-a'})).toBeChecked();
  await activePane.getByRole('checkbox',{name:'fixture-model-b'}).uncheck();
  await expect(activePane.getByRole('button',{name:'保存模型草稿'})).toBeDisabled();
  expect(catalogWrites).toHaveLength(0);
  await activePane.getByRole('checkbox',{name:'确认仅保存当前账号的模型草稿，不发布模型。'}).check();
  await activePane.getByRole('button',{name:'保存模型草稿'}).click();
  await expect(activePane.getByText('模型草稿已保存，仍未发布。')).toBeVisible();
  expect(catalogWrites).toHaveLength(1);
  expect(catalogWrites[0]).toMatchObject({model_ids:['fixture-model-a']});
  await activePane.getByRole('button',{name:'重新读取'}).click();
  await expect(activePane.getByRole('checkbox',{name:'fixture-model-a'})).toBeChecked();
  await expect(activePane.getByRole('checkbox',{name:'fixture-model-b'})).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  // Cross a full document reload: persisted pending account and its catalog must be
  // reopened, never recreated by the add dialog or authorized by a catalog read.
  await page.reload();
  const row = page.locator(`[data-account-id="${createdId}"]`);
  await expect(row).toHaveCount(1);
  await expect(row.getByText('待登录', {exact:true})).toBeVisible();
  await row.getByRole('button',{name:'设置',exact:true}).click();
  const settings = page.getByRole('dialog');
  await settings.getByRole('tab',{name:'提供商'}).click();
  const reopened = settings.getByRole('region',{name:'账号私有模型目录'});
  await expect(reopened.getByRole('checkbox',{name:'fixture-model-a'})).toBeChecked();
  await expect(reopened.getByRole('checkbox',{name:'fixture-model-b'})).toHaveCount(0);
  expect(catalogWrites).toHaveLength(1);
  expect(writes).toHaveLength(1);
});

// Static account menu requires the account API envelope, even when there are no installed plugins.
async function stubEmptyAccounts(page: import('@playwright/test').Page) {
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?(?:\?.*)?$/, route => {
    const path = new URL(route.request().url()).pathname;
    const responses:Record<string,unknown> = {
      [accountRoot]: {accounts:[]},
      [accountRoot+'/create-options']: {providers:[]},
      [accountRoot+'/connections']: {connections:[]},
      [accountRoot+'/usage/snapshot']: {at:null,results:[]},
      [accountRoot+'/groups']: {groups:[]},
    };
    const data = responses[path];
    return route.request().method()==='GET' && data
      ? route.fulfill({json:{success:true,data}}) : route.fulfill({status:404,json:{success:false}});
  });
}

test('native API preset navigation opens a prefilled draft without submitting', async ({ page }) => {
  await loginAsAdmin(page);
  await stubEmptyAccounts(page);
  let writes = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/channels') writes += 1;
  });
  await page.goto('/plugins');
  await page.getByRole('navigation',{name:'插件工作台'}).getByRole('link',{name:'账号',exact:true}).click();
  await page.getByRole('button',{name:'添加账号',exact:true}).click();
  await page.getByRole('dialog').locator('a[href$="preset=openai"]').click();
  const dialog = page.getByRole('dialog', { name: '添加供应商' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('名称 *', { exact: true })).toHaveValue('OpenAI');
  await expect(dialog.getByLabel('Base URL', { exact: true })).toHaveValue('https://api.openai.com/v1');
  await expect(dialog.getByLabel('供应商类型')).toHaveValue('openai_compatible');
  const pane = dialog.getByRole('region', { name: '模型清单' });
  await pane.getByLabel('上游模型 ID').fill('draft-one, draft-two');
  await pane.getByRole('button', { name: '添加', exact: true }).click();
  await expect(pane.getByRole('checkbox', { name: 'draft-one' })).toBeChecked();
  await pane.getByLabel('搜索模型').fill('two');
  await pane.getByRole('button', { name: '取消选中筛选结果' }).click();
  await expect(pane.getByRole('checkbox', { name: 'draft-two' })).not.toBeChecked();
  await expect(pane.getByRole('button', { name: '获取模型' })).toBeDisabled();
  await dialog.getByRole('button', {name:'取消', exact:true}).click();
  expect(writes).toBe(0);
});


test('custom API model selection is included in the explicit supplier create payload', async ({page}) => {
  await loginAsAdmin(page);
  await stubEmptyAccounts(page);
  await page.goto('/plugins');
  await page.getByRole('navigation',{name:'插件工作台'}).getByRole('link',{name:'账号',exact:true}).click();
  await page.getByRole('button',{name:'添加账号',exact:true}).click();
  await page.getByRole('dialog').locator('a[href$="preset=openai"]').click();
  const dialog = page.getByRole('dialog',{name:'添加供应商'});
  const pane = dialog.getByRole('region',{name:'模型清单'});
  await pane.getByLabel('上游模型 ID').fill('fixture-selected, fixture-unselected');
  await pane.getByRole('button',{name:'添加',exact:true}).click();
  await pane.getByRole('checkbox',{name:'fixture-unselected'}).uncheck();
  await expect(pane.getByRole('checkbox',{name:'fixture-selected'})).toBeChecked();
  const requested = page.waitForRequest(req=>req.method()==='POST' && new URL(req.url()).pathname==='/api/channels');
  // Static suite: the established fixture returns an add receipt without contacting an upstream.
  await dialog.getByRole('button',{name:'添加',exact:true}).last().click();
  const req = await requested;
  expect(req.postDataJSON()).toMatchObject({models:['fixture-selected'],channel_type:'openai_compatible'});
  await expect(dialog).toHaveCount(0);
});

test('account settings refreshes only the confirmed unpublished model draft for this account', async ({ page }) => {
  await loginAsAdmin(page);
  const current = { ...existingAccount, pre_enroll_account_id: preEnroll.id };
  const catalogPath = `/api/plugins/accounts/pre-enrollments/${preEnroll.id}/catalog`;
  let refreshes = 0;
  const catalog = () => ({ account_id: preEnroll.id, account_revision: 1, catalog_revision: refreshes + 1,
    source_lock: codeartsLock, state:'draft', published:false, model_ids:refreshes ? ['new-private'] : ['old-private'],
    origin:refreshes ? 'plugin_sync' : 'manual_staging', sync_state:refreshes ? 'fresh' : 'manual', sync_error:null });
  await page.route('**'+catalogPath, route => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({ json:{success:true,data:{catalog:catalog()}} });
  });
  await page.route('**'+catalogPath+'/refresh', route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({expected_account_revision:1,expected_catalog_revision:1});
    refreshes++;
    return route.fulfill({ json:{success:true,data:{catalog:catalog()}} });
  });
  await page.route(/\/api\/plugins\/provider-accounts(?:\/.*)?(?:\?.*)?$/, route => {
    expect(route.request().method()).toBe('GET');
    const path = new URL(route.request().url()).pathname;
    const rows: Record<string,unknown> = {
      [accountRoot]:{accounts:[current]}, [accountRoot+'/'+current.id]:{account:current},
      [accountRoot+'/groups']:{groups:[]}, [accountRoot+'/provider-groups']:{groups:[],assignments:{}},
      [accountRoot+'/usage/snapshot']:{at:null,results:[]}, [accountRoot+'/connections']:{connections:[]},
    };
    return rows[path] ? route.fulfill({json:{success:true,data:rows[path]}}) : route.fulfill({status:404,json:{success:false}});
  });
  await page.goto('/plugins');
  await page.getByRole('navigation',{name:'插件工作台'}).getByRole('link',{name:'账号',exact:true}).click();
  const open = async () => {
    await page.locator(`[data-account-id="${current.id}"]`).getByRole('button',{name:'设置',exact:true}).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('tab',{name:'提供商'}).click();
    return dialog.getByRole('region',{name:'账号私有模型目录'});
  };
  const pane = await open();
  await expect(pane.getByRole('checkbox',{name:'old-private'})).toBeChecked();
  const refresh = pane.getByRole('button',{name:'从远端刷新草稿'});
  await expect(refresh).toBeDisabled();
  expect(refreshes).toBe(0);
  await pane.getByRole('checkbox',{name:'确认从此账号的插件刷新并替换当前草稿，不审核或发布模型。'}).check();
  await refresh.click();
  await expect(pane.getByRole('checkbox',{name:'new-private'})).toBeChecked();
  await expect(pane.getByRole('checkbox',{name:'old-private'})).toHaveCount(0);
  await expect(refresh).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const reopened = await open();
  await expect(reopened.getByRole('checkbox',{name:'new-private'})).toBeChecked();
  expect(refreshes).toBe(1);
});
