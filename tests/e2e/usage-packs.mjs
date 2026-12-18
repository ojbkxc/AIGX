import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const usagePackPlanIds = Object.freeze({
  plus: '12581d5f-e2ef-4ee5-8b2f-9936e35e56f8',
  pro: '7f12a1d5-61b7-4fab-abc7-f1cefd6764d8',
});

export async function verifyUsagePacks({ base, mockPort, api, login, adminToken, log }) {
  assert.equal(new URL(base).hostname, '127.0.0.1', 'usage-pack test requires a loopback gateway');
  const request = (method, path, body, token = adminToken) => api(base, method, path, body, token);
  const data = async (method, path, body, token) => {
    const result = await request(method, path, body, token);
    assert.ok(result.ok && result.body?.success === true, `${method} ${path}: HTTP ${result.status}`);
    return result.body.data;
  };
  const get = (path, token) => data('GET', path, undefined, token);
  const [users, plans, quotaRate] = await Promise.all([
    get('/api/users?size=2'), get('/api/plans'), get('/api/public/quota-rate'),
  ]);
  assert.deepEqual(users.map((user) => [user.email, user.role]), [['admin@gmail.com', 'admin']],
    'usage-pack test requires a fresh gateway with only its bootstrap administrator');
  assert.ok(!plans.some((plan) => Object.values(usagePackPlanIds).includes(plan.id)), 'fixture plan IDs must be unused');
  assert.equal(quotaRate.quota_per_yuan, 200, 'usage-pack pricing fixture assumes 200 quota per CNY');

  const model = 'e2e-usage-pack-model';
  const group = 'e2e-usage-pack-group';
  const initialBalance = 20_000;
  await data('POST', '/api/groups', { name: group, ratio: 1.5, allowed_models: [model] });
  const ratios = await data('PATCH', '/api/ratios', { group_ratio: { [group]: { expected: null, value: 1.5 } } });
  assert.equal(ratios.group_ratio[group], 1.5);
  const channel = await data('POST', '/api/channels', {
    name: 'browser-e2e-usage-pack-upstream', channel_type: 'openai_compatible',
    base_url: `http://127.0.0.1:${mockPort}/v1`, api_key: 'synthetic-usage-pack-upstream',
    status: 'enabled', models: [model],
  });
  assert.ok(channel.id);
  await data('POST', '/api/pricing', {
    model_name: model, input_price: 0, output_price: 100_000, price_type: 'token',
  });

  const totals = { plus: 4600, pro: 3800 };
  const period = 30 * 86_400;
  for (const tier of ['plus', 'pro']) {
    const saved = await data('POST', '/api/plans', {
      id: usagePackPlanIds[tier], name: `E2E usage pack ${totals[tier]}`, plan_type: 'subscription',
      price: 1, total_amount: totals[tier], duration_unit: 'day', duration_value: 30,
      quota_reset_period: 'never', billing_mode: 'token',
      allow_balance_pay: true, allow_wallet_overflow: true, block_same_plan_overlap: true,
    });
    assert.equal(saved.id, usagePackPlanIds[tier], 'admin API must save the exact configured plan ID');
  }

  const email = 'usage-pack-ledger@example.test';
  const password = `E2e-${randomBytes(12).toString('base64url')}`;
  const user = await data('POST', '/api/users', { email, password, role: 'user', group, quota: initialBalance });
  assert.ok(user.id);
  assert.equal(user.group, group);
  const session = await login(password, email);
  const userToken = session.body?.data?.token ?? session.body?.token;
  assert.ok(session.ok && userToken, `usage-pack user login: HTTP ${session.status}`);

  const wallet = () => get(`/api/users/${encodeURIComponent(user.id)}/quota-ledger`);
  const subs = () => get('/api/subscription/self', userToken);
  const buy = (tier) => request('POST', '/api/subscription/balance/pay', {
    plan_id: usagePackPlanIds[tier], operation_id: randomUUID(),
  }, userToken);
  const pro = await data('POST', '/api/subscription/admin/bind', {
    user_id: user.id, plan_id: usagePackPlanIds.pro, operation_id: randomUUID(),
  });
  assert.ok(pro.id && Number.isSafeInteger(pro.start_time));
  assert.equal(pro.user_id, user.id);
  assert.equal(pro.plan_id, usagePackPlanIds.pro);
  assert.equal(pro.amount_total, totals.pro);
  assert.equal(pro.end_time - pro.start_time, period);
  // The gateway timestamps purchases in whole seconds. Establish a strict expiry order.
  await delay(Math.max(0, (pro.start_time + 1) * 1000 - Date.now()));
  const bought = await buy('plus');
  assert.ok(bought.ok && bought.body?.data?.id, `cross-tier purchase: HTTP ${bought.status}`);
  const plus = bought.body.data;
  assert.equal(plus.user_id, user.id);
  assert.equal(plus.plan_id, usagePackPlanIds.plus);
  assert.equal(plus.amount_total, totals.plus);
  assert.equal(plus.end_time - plus.start_time, period);
  assert.ok(pro.end_time < plus.end_time, 'the Pro pack must expire before the Plus pack');

  const walletAfterPurchase = await wallet();
  const afterPurchase = await subs();
  assert.equal(walletAfterPurchase.available_quota, String(initialBalance - 200));
  const purchases = walletAfterPurchase.entries.filter((entry) => entry.kind === 'subscription_purchase');
  assert.deepEqual(purchases.map((entry) => entry.delta_quota), ['-200']);
  assert.equal(afterPurchase.length, 2);
  for (const tier of ['plus', 'pro']) {
    const duplicate = await buy(tier);
    assert.equal(duplicate.status, 400, `${tier} repurchase must be rejected while its pack has quota`);
    assert.match(duplicate.body?.error ?? duplicate.text, /同一套餐仍有未到期且可用的额度/);
  }
  assert.deepEqual(await subs(), afterPurchase, 'rejected purchases cannot create subscriptions');
  assert.deepEqual(await wallet(), walletAfterPurchase, 'rejected purchases cannot debit the wallet');

  const key = await data('POST', '/api/tokens', { name: 'usage-pack-ledger', allowed_models: [model] }, userToken);
  assert.ok(key.id && key.plain_key);
  const logQuery = new URLSearchParams({ user: user.id, model, size: '10' });
  const seen = new Set();
  let billed = 0;
  for (const { label, cost, proUsed, plusUsed, walletUsed } of [
    { label: 'earliest expiry', cost: 289, proUsed: 289, plusUsed: 0, walletUsed: 0 },
    { label: 'earliest pack cannot cover the hold', cost: 340, proUsed: 289, plusUsed: 340, walletUsed: 0 },
    { label: 'neither pack can cover the hold', cost: 600, proUsed: 289, plusUsed: 340, walletUsed: 600 },
  ]) {
    // The upstream returns 20 output tokens (400 base quota). Admission reserves 256 tokens
    // (5120 base quota), so a used pack cannot cover a second hold at its own multiplier.
    const reply = await request('POST', '/v1/chat/completions', {
      model, max_tokens: 256, messages: [{ role: 'user', content: `Usage pack ledger: ${label}` }],
    }, key.plain_key);
    assert.ok(reply.ok && reply.body?.choices?.[0]?.message?.content, `${label}: inference HTTP ${reply.status}`);
    let row;
    for (let attempt = 0; attempt < 30; attempt++) {
      const rows = await get(`/api/logs/requests?${logQuery}`);
      const fresh = rows.filter((item) => !seen.has(item.id));
      assert.ok(fresh.length <= 1, `${label}: expected exactly one new request ledger entry`);
      [row] = fresh;
      if (row) break;
      await delay(250);
    }
    assert.ok(row?.request_id, `${label}: missing request log`);
    seen.add(row.id);
    assert.deepEqual([row.channel_id, row.key_id, row.status_code, row.output_tokens, row.cost, row.station_charge_unconfirmed],
      [channel.id, key.id, 200, 20, cost, false], `${label}: request charge`);
    billed += cost;

    const [currentSubs, currentWallet, keys, account] = await Promise.all([
      subs(), wallet(), get('/api/tokens', userToken), get('/api/users/me', userToken),
    ]);
    assert.equal(currentSubs.length, 2);
    for (const [sub, used] of [[pro, proUsed], [plus, plusUsed]]) {
      const current = currentSubs.find((entry) => entry.id === sub.id);
      assert.deepEqual([current?.amount_total, current?.amount_used, current?.amount_reserved ?? 0, current?.end_time],
        [sub.amount_total, used, 0, sub.end_time], `${label}: package ${sub.plan_id}`);
    }
    assert.equal(keys.find((entry) => entry.id === key.id)?.used_quota, billed, `${label}: key usage`);
    assert.equal(account.group, group, `${label}: membership must preserve the billing group`);
    assert.equal(currentWallet.available_quota, String(initialBalance - 200 - walletUsed), `${label}: wallet balance`);
    assert.equal(currentWallet.book_balance_quota, currentWallet.available_quota, `${label}: wallet holds must close`);
    assert.deepEqual(currentWallet.entries.filter((entry) => entry.kind === 'wallet_usage').map((entry) => entry.delta_quota),
      walletUsed ? [String(-walletUsed)] : [], `${label}: wallet usage entries`);
  }
  log('PASS — Pro 0.7225、Plus 0.85、按到期选单包、钱包兜底及同套餐拒购均已对账');
}
