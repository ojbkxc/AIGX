// Exercise the ordinary and paid customer paths on the disposable CI gateway.
import assert from 'node:assert/strict';

export async function verifyGptEntitlement({ base, upstream, api, adminToken, password, login, newKey }) {
  for (const url of [base, upstream]) assert.equal(new URL(url).hostname, '127.0.0.1');
  const admin = (method, path, payload) => api(base, method, path, payload, adminToken);
  const listGroups = await admin('GET', '/api/groups');
  const baseline = listGroups.body.data.find((g) => g.name === 'default');
  assert.ok(baseline);
  const group = 'E2E-Paid-GPT';
  const alias = 'e2e-paid-family';
  const model = 'gpt-e2e-paid';
  assert.ok((await admin('POST', '/api/groups', { name: group, ratio: 1, gpt_access: true })).ok);
  const channel = await admin('POST', '/api/channels', {
    name: alias, channel_type: 'openai_compatible', base_url: upstream + '/v1',
    api_key: 'sk-local-fixture', models: [model], status: 'enabled', priority: 200, weight: 100,
  });
  assert.ok(channel.ok && channel.body?.data?.id);
  assert.ok((await admin('POST', '/api/models/mappings', {
    alias, target: model, provider: 'openai_compatible', enabled: true, create: true,
  })).ok);
  for (const model_name of [alias, model]) {
    assert.ok((await admin('POST', '/api/pricing', {
      model_name, input_price: 20, output_price: 40, price_type: 'token',
    })).ok);
  }
  const email = 'gpt-membership@example.test';
  const created = await admin('POST', '/api/users', { email, password, role: 'user', quota: 100000 });
  assert.ok(created.ok && created.body?.data?.id);
  const session = await login(password, email);
  const token = session.body?.data?.token ?? session.body?.token;
  assert.ok(token);
  const key = await newKey('e2e-paid-model-gate', [alias, model], created.body.data.id);
  const plan = await admin('POST', '/api/plans', {
    name: 'E2E GPT access', plan_type: 'subscription', duration_unit: 'day',
    duration_value: 30, price: 1, total_amount: 6000, allow_balance_pay: true, upgrade_group: group,
  });
  assert.ok(plan.ok && plan.body?.data?.id);
  const send = (path, m) => api(base, 'POST', path, {
    model: m, messages: [{ role: 'user', content: 'hello' }], max_tokens: 16,
  }, key.key);
  const list = async () => {
    const result = await api(base, 'GET', '/v1/models', undefined, key.key);
    assert.ok(result.ok);
    return result.body.data.map((row) => row.id);
  };
  try {
    const changed = await admin('PUT', '/api/groups/default', { ...baseline, gpt_access: false });
    assert.equal(changed.body?.data?.gpt_access, false);
    assert.equal((await send('/v1/chat/completions', model)).status, 403);
    assert.equal((await send('/chat/completions', alias)).status, 403);
    assert.ok(!(await list()).includes(alias));
    const purchase = await api(base, 'POST', '/api/subscription/balance/pay', {
      plan_id: plan.body.data.id, operation_id: 'e2e-gpt-membership',
    }, token);
    assert.ok(purchase.ok, 'buy configured plan');
    assert.ok((await list()).includes(alias));
    assert.equal((await send('/v1/chat/completions', alias)).status, 200);
  } finally {
    assert.ok((await admin('PUT', '/api/groups/default', { ...baseline, gpt_access: true })).ok);
    assert.ok((await admin('DELETE', '/api/channels/' + channel.body.data.id, { password })).ok);
  }
}
