// P15 independent acceptance against a disposable loopback gateway + mock upstream.
// Only synthetic users/models/channels/plans are created; no production customer or
// real billing endpoint is contacted. The gateway process and tempdir are owned by
// run-browser-e2e.mjs and removed on exit.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { usagePackPlanIds } from './usage-packs.mjs';

const PLUS_PLAN_ID = usagePackPlanIds.plus;
const PRO_PLAN_ID = usagePackPlanIds.pro;
// Online old next-month count card shape (not one of the two bound usage-pack IDs).
const CARD_PLAN_ID = '0be4b15d-7729-451f-ad5d-706a5dfa4ff8';

const PLUS_GROUP = 'e2e-accept-plus';
const PRO_GROUP = 'e2e-accept-pro';
const MANUAL_GROUP = 'e2e-accept-manual';

const MODEL = 'e2e-accept-model';
const DRAIN_MODEL = 'e2e-accept-drain-model';
const FAIL_MODEL = 'e2e-accept-fail-model';

const QUOTA_PER_YUAN = 200;
const WALLET_PURCHASE = 200; // plan.price = 1 CNY at 200 quota/CNY.
const PRO_ESTIMATE = 3700; // ceil(256 output tokens * 100000 CNY/1M * 0.7225 * 200)
const PLUS_ESTIMATE = 4352; // ceil(256 * 100000 / 1e6 * 0.85 * 200)
const PRO_ACTUAL = 289; // 20 output tokens at Pro pack rate.
const PLUS_ACTUAL = 340; // 20 output tokens at Plus pack rate.
const FLAT_COUNT = 200; // count-mode billing_flat_quota for the old month card.
const PERIOD = 30 * 86_400;

function errorText(result) {
  const value = result.body?.error ?? result.body?.message ?? result.text;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export async function verifyPricingGaAcceptance({ base, mockPort, api, login, adminToken, log }) {
  assert.equal(new URL(base).hostname, '127.0.0.1', 'pricing acceptance requires a loopback gateway');
  const mockBase = `http://127.0.0.1:${mockPort}`;
  const request = (method, path, body, token = adminToken) => api(base, method, path, body, token);
  const data = async (method, path, body, token) => {
    const result = await request(method, path, body, token);
    assert.ok(result.ok && result.body?.success === true,
      `${method} ${path}: HTTP ${result.status} ${errorText(result)}`);
    return result.body.data;
  };
  const password = `E2e-${randomBytes(12).toString('base64url')}`;
  const userEmail = (tag) => `accept-${tag}-${randomBytes(4).toString('hex')}@example.test`;

  const fixtureCounts = async () => {
    const response = await fetch(`${mockBase}/test/usage-pack-fixture-counts`, {
      signal: AbortSignal.timeout(5000),
    });
    assert.ok(response.ok, 'mock usage-pack fixture counts unavailable');
    return response.json();
  };
  const releaseHolds = async () => {
    const response = await fetch(`${mockBase}/test/release-usage-pack-holds`, {
      method: 'POST', signal: AbortSignal.timeout(5000),
    });
    assert.ok(response.ok, `mock hold release failed: HTTP ${response.status}`);
    return response.json();
  };
  const waitFixture = async (predicate, label, timeout = 5000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      last = await fixtureCounts();
      if (predicate(last)) return last;
      await delay(50);
    }
    throw new Error(`mock fixture condition timeout: ${label}: ${JSON.stringify(last)}`);
  };

  const originalPlans = await data('GET', '/api/plans');
  const originalPlus = originalPlans.find((plan) => plan.id === PLUS_PLAN_ID);
  const originalPro = originalPlans.find((plan) => plan.id === PRO_PLAN_ID);
  assert.ok(originalPlus && originalPro, 'usage-pack fixture plans must exist before acceptance');
  assert.equal((await data('GET', '/api/public/quota-rate')).quota_per_yuan, QUOTA_PER_YUAN,
    'acceptance fixtures assume 200 quota per CNY');

  const ensureGroup = async (name, ratio) => {
    const body = {
      name, ratio, description: 'P15 pricing acceptance fixture',
      allowed_models: [MODEL, DRAIN_MODEL, FAIL_MODEL],
    };
    const created = await request('POST', '/api/groups', body, adminToken);
    if (created.status === 409) {
      await data('PUT', `/api/groups/${encodeURIComponent(name)}`, body, adminToken);
    } else {
      assert.ok(created.ok && created.body?.success === true,
        `create group ${name}: HTTP ${created.status} ${errorText(created)}`);
    }
  };
  await ensureGroup(PLUS_GROUP, 1.7);
  await ensureGroup(PRO_GROUP, 2.3);
  await ensureGroup(MANUAL_GROUP, 1.0);

  await data('POST', '/api/pricing', {
    model_name: MODEL, input_price: 0, output_price: 100_000, price_type: 'token', listed: true,
  });
  await data('POST', '/api/pricing', {
    model_name: DRAIN_MODEL, input_price: 0, output_price: 20, price_type: 'token', listed: true,
  });
  await data('POST', '/api/pricing', {
    model_name: FAIL_MODEL, input_price: 0, output_price: 100_000, price_type: 'token', listed: true,
  });
  const mainChannel = await data('POST', '/api/channels', {
    name: 'browser-e2e-pricing-accept-upstream', channel_type: 'openai_compatible',
    base_url: `${mockBase}/v1`, api_key: 'synthetic-pricing-accept-upstream',
    status: 'enabled', models: [MODEL, DRAIN_MODEL],
  });
  const failChannel = await data('POST', '/api/channels', {
    name: 'browser-e2e-pricing-accept-fail-upstream', channel_type: 'openai_compatible',
    base_url: `${mockBase}/v1`, api_key: 'synthetic-pricing-accept-fail-upstream',
    status: 'enabled', models: [FAIL_MODEL],
  });
  assert.ok(mainChannel.id && failChannel.id);

  const planBody = (snapshot, overrides) => {
    const body = {
      id: snapshot.id,
      name: snapshot.name,
      price: 1,
      quota: snapshot.quota ?? 0,
      duration_days: snapshot.duration_days ?? 30,
      group: snapshot.group || 'default',
      allowed_models: snapshot.allowed_models ?? [],
      description: snapshot.description ?? '',
      enabled: true,
      plan_type: snapshot.plan_type || 'subscription',
      duration_unit: 'day',
      duration_value: 30,
      custom_seconds: 0,
      total_amount: snapshot.total_amount,
      quota_reset_period: 'never',
      quota_reset_custom_seconds: 0,
      allow_balance_pay: true,
      allow_wallet_overflow: false,
      max_purchase_per_user: 0,
      block_same_plan_overlap: true,
      upgrade_group: snapshot.upgrade_group ?? '',
      downgrade_group: '',
      sort_order: snapshot.sort_order ?? 0,
      billing_mode: 'token',
      ...overrides,
    };
    if (snapshot.membership_tier != null) body.membership_tier = snapshot.membership_tier;
    return body;
  };
  const configurePackPlans = async ({ plusTotal = 4600, proTotal = 3800 } = {}) => {
    const plus = await data('POST', '/api/plans',
      planBody(originalPlus, { total_amount: plusTotal, upgrade_group: PLUS_GROUP }), adminToken);
    const pro = await data('POST', '/api/plans',
      planBody(originalPro, { total_amount: proTotal, upgrade_group: PRO_GROUP }), adminToken);
    assert.equal(plus.id, PLUS_PLAN_ID);
    assert.equal(pro.id, PRO_PLAN_ID);
    assert.equal(plus.allow_wallet_overflow, false);
    assert.equal(pro.allow_wallet_overflow, false);
    assert.equal(plus.block_same_plan_overlap, true);
    assert.equal(pro.block_same_plan_overlap, true);
  };
  const cardPlanBody = {
    id: CARD_PLAN_ID, name: 'Accept old count month card', price: 1, quota: 0, duration_days: 30,
    group: 'default', allowed_models: [], description: 'P15 old next-month count card fixture',
    enabled: true, plan_type: 'subscription', duration_unit: 'day', duration_value: 30,
    custom_seconds: 0, total_amount: 30_000, quota_reset_period: 'never',
    quota_reset_custom_seconds: 0, allow_balance_pay: true, allow_wallet_overflow: true,
    max_purchase_per_user: 0, block_same_plan_overlap: false, upgrade_group: PLUS_GROUP,
    downgrade_group: '', sort_order: 0, billing_mode: 'count',
  };
  await data('POST', '/api/plans', cardPlanBody, adminToken);

  // Synthetic users below each log in once. The gateway's per-IP login limiter
  // defaults to 10 attempts/60s and counts the bootstrap admin + usage-packs
  // logins too, so raise the (disposable gateway) policy before creating users.
  // Not restored in finally: the limiter cache keeps its 60s counter, and a
  // restored 10/min limit would reject the remaining modules of this process.
  const securityPolicy = await data('GET', '/api/security/policy', undefined, adminToken);
  assert.equal(typeof securityPolicy.rateLimitPerMinute, 'number');
  const raisedPolicy = await data('PUT', '/api/security/policy', {
    rate_limit_per_minute: 1000,
  }, adminToken);
  assert.equal(raisedPolicy.rateLimitPerMinute, 1000);

  const createUser = async (tag, quota = 20_000) => {
    const email = userEmail(tag);
    const created = await data('POST', '/api/users', { email, password, role: 'user', quota, group: 'default' });
    assert.ok(created.id);
    const session = await login(password, email);
    const token = session.body?.data?.token ?? session.body?.token;
    assert.ok(session.ok && token, `user login ${email}: HTTP ${session.status}`);
    return { id: created.id, email, token };
  };
  const createKey = (userToken, name) => data('POST', '/api/tokens', {
    name, allowed_models: [MODEL, DRAIN_MODEL, FAIL_MODEL],
  }, userToken);
  const listKeys = (userToken) => data('GET', '/api/tokens', undefined, userToken);
  const me = async (userToken) => {
    const result = await request('GET', '/api/users/me', undefined, userToken);
    assert.ok(result.ok && result.body?.success === true, `users/me: HTTP ${result.status} ${errorText(result)}`);
    return result.body.data;
  };
  const self = async (userToken) => {
    const result = await request('GET', '/api/subscription/self', undefined, userToken);
    assert.ok(result.ok && result.body?.success === true,
      `subscription/self: HTTP ${result.status} ${errorText(result)}`);
    return { items: result.body.data, tier: result.body.membership_tier };
  };
  const ledger = (userId) => data('GET',
    `/api/users/${encodeURIComponent(userId)}/quota-ledger?limit=100`, undefined, adminToken);
  const buy = (userToken, planId, operationId = randomUUID()) => request(
    'POST', '/api/subscription/balance/pay', { plan_id: planId, operation_id: operationId }, userToken);
  const buyOk = async (userToken, planId, operationId = randomUUID()) => {
    const result = await buy(userToken, planId, operationId);
    assert.ok(result.ok && result.body?.success === true,
      `balance/pay ${planId}: HTTP ${result.status} ${errorText(result)}`);
    return result.body.data;
  };
  const bind = (userId, planId) => data('POST', '/api/subscription/admin/bind', {
    user_id: userId, plan_id: planId, operation_id: randomUUID(),
  }, adminToken);
  const cancel = (subscriptionId) => data('POST',
    `/api/subscription/admin/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {}, adminToken);
  const sendChat = (key, { model = MODEL, content, maxTokens = 256 } = {}) => request(
    'POST', '/v1/chat/completions', {
      model, max_tokens: maxTokens, messages: [{ role: 'user', content }],
    }, key.plain_key);
  const logRows = async (userId, model) => {
    const query = new URLSearchParams({ user: userId, model, size: '100' });
    return data('GET', `/api/logs/requests?${query}`, undefined, adminToken);
  };
  const waitNewLogs = async (userId, model, seen, count, label) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const rows = await logRows(userId, model);
      const fresh = rows.filter((row) => !seen.has(row.id));
      if (fresh.length >= count) {
        fresh.forEach((row) => seen.add(row.id));
        return fresh;
      }
      await delay(100);
    }
    throw new Error(`missing ${count} request log(s): ${label}`);
  };
  const waitSelf = async (userToken, predicate, label, timeout = 8000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      last = await self(userToken);
      if (predicate(last)) return last;
      await delay(100);
    }
    throw new Error(`subscription condition timeout: ${label}: ${JSON.stringify(last)}`);
  };
  const findSub = (items, id) => items.find((item) => item.id === id);
  const purchaseDeltas = (ledg) => ledg.entries
    .filter((entry) => entry.kind === 'subscription_purchase')
    .map((entry) => String(entry.delta_quota));
  const walletUsageDeltas = (ledg) => ledg.entries
    .filter((entry) => entry.kind === 'wallet_usage')
    .map((entry) => String(entry.delta_quota));

  try {
    // ── 1. 同档续购、跨档购买、幂等重放、并发购包 ────────────────────────
    await configurePackPlans({ plusTotal: 4600, proTotal: 3800 });
    const buyer = await createUser('buyer');
    const buyerKey = await createKey(buyer.token, 'accept-buyer');

    const proOp = randomUUID();
    const pro = await buyOk(buyer.token, PRO_PLAN_ID, proOp);
    assert.equal(pro.plan_id, PRO_PLAN_ID);
    assert.equal(pro.amount_total, 3800);
    assert.equal(pro.end_time - pro.start_time, PERIOD, 'Pro pack is an independent 30-day pack');
    assert.equal(pro.source, 'balance');
    assert.equal((await me(buyer.token)).group, PRO_GROUP, 'Pro purchase enters the Pro group');
    assert.equal((await self(buyer.token)).tier, 'pro');
    let wallet = await ledger(buyer.id);
    assert.equal(String(wallet.available_quota), String(20_000 - WALLET_PURCHASE));
    assert.deepEqual(purchaseDeltas(wallet), [String(-WALLET_PURCHASE)]);

    const duplicatePro = await buy(buyer.token, PRO_PLAN_ID);
    assert.equal(duplicatePro.status, 400, `same-plan purchase must be rejected: ${errorText(duplicatePro)}`);
    assert.match(errorText(duplicatePro), /同一套餐仍有未到期且可用的额度/);
    assert.deepEqual(await ledger(buyer.id), wallet, 'rejected purchase must not debit the wallet');
    assert.equal((await self(buyer.token)).items.length, 1, 'rejected purchase must not create a pack');

    const replay = await buy(buyer.token, PRO_PLAN_ID, proOp);
    assert.ok(replay.ok && replay.body?.success === true, `operation replay: HTTP ${replay.status}`);
    assert.equal(replay.body.data.id, pro.id, 'replayed operation must return the original subscription');
    assert.deepEqual(await ledger(buyer.id), wallet, 'replayed operation must not debit twice');
    assert.equal((await self(buyer.token)).items.length, 1);

    // Different expiry day: buy the cross-tier pack in a later second.
    await delay(1100);
    const plusOp = randomUUID();
    const plus = await buyOk(buyer.token, PLUS_PLAN_ID, plusOp);
    assert.equal(plus.plan_id, PLUS_PLAN_ID);
    assert.equal(plus.amount_total, 4600);
    assert.equal(plus.end_time - plus.start_time, PERIOD);
    assert.ok(plus.start_time > pro.start_time && plus.end_time > pro.end_time,
      'each pack keeps its own 30-day end time; buying Pro must not extend the old Plus pack');
    assert.equal((await me(buyer.token)).group, PRO_GROUP, 'highest active tier keeps the Pro group');
    assert.equal((await self(buyer.token)).tier, 'pro');
    wallet = await ledger(buyer.id);
    assert.equal(String(wallet.available_quota), String(20_000 - 2 * WALLET_PURCHASE));
    assert.deepEqual(purchaseDeltas(wallet), [String(-WALLET_PURCHASE), String(-WALLET_PURCHASE)]);
    const duplicatePlus = await buy(buyer.token, PLUS_PLAN_ID);
    assert.equal(duplicatePlus.status, 400);
    assert.match(errorText(duplicatePlus), /同一套餐仍有未到期且可用的额度/);

    // Concurrent fresh purchases of one plan: exactly one pack and one debit.
    const concurrentUser = await createUser('concurrent-buy');
    const attempts = await Promise.all(Array.from({ length: 5 }, () => buy(concurrentUser.token, PLUS_PLAN_ID)));
    const succeeded = attempts.filter((attempt) => attempt.ok && attempt.body?.success === true);
    assert.equal(succeeded.length, 1, `concurrent purchases must have one winner: ${JSON.stringify(attempts.map((a) => a.status))}`);
    assert.equal((await self(concurrentUser.token)).items.length, 1, 'concurrent purchases create one pack');
    const concurrentWallet = await ledger(concurrentUser.id);
    assert.equal(String(concurrentWallet.available_quota), String(20_000 - WALLET_PURCHASE));
    assert.deepEqual(purchaseDeltas(concurrentWallet), [String(-WALLET_PURCHASE)]);
    log('PASS — same-plan rejection, cross-tier independent packs, operation replay and concurrent purchase debit once');

    // ── 2. 最早到期先扣、单包整包覆盖不跨包、overflow=false 拒绝且不误扣 ──
    const buyerSeen = new Set();
    const first = await sendChat(buyerKey, { content: 'accept earliest pro pack' });
    assert.ok(first.ok && first.body?.choices?.[0]?.message?.content, `first request: HTTP ${first.status}`);
    let [row] = await waitNewLogs(buyer.id, MODEL, buyerSeen, 1, 'buyer pro charge');
    assert.deepEqual([row.channel_id, row.key_id, row.status_code, row.output_tokens, row.cost],
      [mainChannel.id, buyerKey.id, 200, 20, PRO_ACTUAL], 'earliest-expiring Pro pack charged at 0.7225');
    let state = await self(buyer.token);
    assert.deepEqual([findSub(state.items, pro.id)?.amount_used, findSub(state.items, plus.id)?.amount_used],
      [PRO_ACTUAL, 0], 'Pro group ratio 2.3 and group multiplier must not be multiplied into the pack rate');
    assert.equal(findSub(state.items, pro.id)?.amount_reserved ?? 0, 0);
    assert.equal((await listKeys(buyer.token)).find((key) => key.id === buyerKey.id)?.used_quota, PRO_ACTUAL);

    const second = await sendChat(buyerKey, { content: 'accept next plus pack' });
    assert.ok(second.ok && second.body?.choices?.[0]?.message?.content, `second request: HTTP ${second.status}`);
    [row] = await waitNewLogs(buyer.id, MODEL, buyerSeen, 1, 'buyer plus charge');
    assert.equal(row.cost, PLUS_ACTUAL, 'Plus pack uses 0.85 while the user group is Pro');
    state = await self(buyer.token);
    assert.deepEqual([findSub(state.items, pro.id)?.amount_used, findSub(state.items, plus.id)?.amount_used],
      [PRO_ACTUAL, PLUS_ACTUAL], 'Pro pack is insufficient for the hold so the next whole pack is chosen');
    assert.equal((await listKeys(buyer.token)).find((key) => key.id === buyerKey.id)?.used_quota,
      PRO_ACTUAL + PLUS_ACTUAL);
    assert.equal(String((await ledger(buyer.id)).available_quota), String(20_000 - 2 * WALLET_PURCHASE),
      'pack usage must not debit the wallet');

    // Each pack alone is below its own 256-token estimate; their sum is enough.
    const proRemaining = 3800 - PRO_ACTUAL;
    const plusRemaining = 4600 - PLUS_ACTUAL;
    assert.ok(proRemaining < PRO_ESTIMATE && plusRemaining < PLUS_ESTIMATE);
    assert.ok(proRemaining + plusRemaining >= PLUS_ESTIMATE);
    const beforeBlocked = await self(buyer.token);
    const blocked = await sendChat(buyerKey, { content: 'accept no cross-pack split' });
    assert.equal(blocked.status, 402, `overflow=false must reject without splitting: HTTP ${blocked.status}`);
    assert.equal(blocked.body?.error?.code ?? blocked.body?.error, 'insufficient_quota');
    const afterBlocked = await self(buyer.token);
    assert.deepEqual(afterBlocked, beforeBlocked, 'rejected request must not hold or debit any pack');
    assert.deepEqual(await ledger(buyer.id), wallet, 'rejected request must not debit the wallet');
    assert.equal((await listKeys(buyer.token)).find((key) => key.id === buyerKey.id)?.used_quota,
      PRO_ACTUAL + PLUS_ACTUAL);
    const buyerRows = await logRows(buyer.id, MODEL);
    assert.equal(buyerRows.filter((item) => Number(item.cost) > 0).reduce((sum, item) => sum + Number(item.cost), 0),
      PRO_ACTUAL + PLUS_ACTUAL, 'request logs must match charged packs');
    log('PASS — earliest-expiry single-pack hold, pack-specific multipliers, no cross-pack split, overflow=false leaves wallet untouched');

    // ── 2b. 同一秒同到期：按 start_time + 稳定订阅 ID 打破平局 ─────────────
    const tieUser = await createUser('tie-break');
    let tiePro;
    let tiePlus;
    for (let attempt = 0; attempt < 5 && !(tiePro && tiePlus); attempt++) {
      while (Date.now() % 1000 > 150) await delay(20);
      const maybePro = await bind(tieUser.id, PRO_PLAN_ID);
      const maybePlus = await bind(tieUser.id, PLUS_PLAN_ID);
      if (maybePro.start_time === maybePlus.start_time) {
        tiePro = maybePro;
        tiePlus = maybePlus;
      } else {
        await cancel(maybePro.id);
        await cancel(maybePlus.id);
      }
    }
    assert.ok(tiePro && tiePlus, 'could not establish two same-second pack grants');
    assert.equal(tiePro.start_time, tiePlus.start_time);
    assert.equal(tiePro.end_time, tiePlus.end_time);
    // The gateway breaks an exact expiry/start tie by the stable subscription
    // ID recorded with each pack (byte order), not by plan name or insert order.
    const tieOrder = [tiePlus, tiePro].sort((a, b) =>
      (a.end_time - b.end_time) || (a.start_time - b.start_time)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const [tieWinner, tieLoser] = tieOrder;
    const tieWinnerCost = tieWinner.plan_id === PLUS_PLAN_ID ? PLUS_ACTUAL : PRO_ACTUAL;
    const tieKey = await createKey(tieUser.token, 'accept-tie');
    const tieSeen = new Set();
    const tieReply = await sendChat(tieKey, { content: 'accept same-expiry tie break' });
    assert.ok(tieReply.ok, `tie-break request: HTTP ${tieReply.status}`);
    const [tieRow] = await waitNewLogs(tieUser.id, MODEL, tieSeen, 1, 'tie-break charge');
    assert.equal(tieRow.cost, tieWinnerCost, 'tie-break charge uses the selected pack rate');
    const tieState = await self(tieUser.token);
    assert.deepEqual([
      findSub(tieState.items, tieWinner.id)?.amount_used,
      findSub(tieState.items, tieLoser.id)?.amount_used,
    ], [tieWinnerCost, 0], 'equal end_time/start_time must choose the stable smaller subscription ID');
    assert.equal((await me(tieUser.token)).group, PRO_GROUP);
    log('PASS — equal expiry with equal start_time breaks ties by stable subscription ID');

    // ── 3. 满额预占不算耗尽、Unsettled 拒绝先于扣款、取消后可再购 ─────────
    await configurePackPlans({ plusTotal: 4600, proTotal: PRO_ESTIMATE });
    const holdUser = await createUser('hold-admission');
    const holdKey = await createKey(holdUser.token, 'accept-hold');
    const holdPro = await buyOk(holdUser.token, PRO_PLAN_ID);
    assert.equal(holdPro.amount_total, PRO_ESTIMATE);
    const holdSeen = new Set();
    const heldPromise = sendChat(holdKey, {
      content: 'fixture: usage-pack hold full pack reservation',
    });
    const heldState = await waitSelf(holdUser.token,
      (value) => {
        const item = findSub(value.items, holdPro.id);
        return item?.amount_used === PRO_ESTIMATE && (item?.amount_reserved ?? 0) === PRO_ESTIMATE;
      }, 'in-flight hold fills the whole pack');
    await waitFixture((counts) => counts.pending >= 1, 'held request reached mock upstream');
    assert.equal(heldState.items.length, 1);
    const heldWallet = await ledger(holdUser.id);
    const whileHeld = await buy(holdUser.token, PRO_PLAN_ID);
    assert.equal(whileHeld.status, 400, `full pending hold must not admit a new pack: ${errorText(whileHeld)}`);
    assert.match(errorText(whileHeld), /待结算/, 'full hold is reported as unsettled, not exhausted');
    assert.deepEqual(await ledger(holdUser.id), heldWallet, 'Unsettled rejection must precede wallet debit');
    assert.equal((await self(holdUser.token)).items.length, 1, 'Unsettled rejection must not create a pack');
    await releaseHolds();
    const heldReply = await heldPromise;
    assert.ok(heldReply.ok && heldReply.body?.choices?.[0]?.message?.content,
      `released hold reply: HTTP ${heldReply.status}`);
    const [heldRow] = await waitNewLogs(holdUser.id, MODEL, holdSeen, 1, 'held request settlement');
    assert.equal(heldRow.cost, PRO_ACTUAL);
    let holdSettled = await self(holdUser.token);
    assert.deepEqual([
      findSub(holdSettled.items, holdPro.id)?.amount_used,
      findSub(holdSettled.items, holdPro.id)?.amount_reserved ?? 0,
    ], [PRO_ACTUAL, 0], 'settlement releases the unused hold and charges only actual usage');
    assert.deepEqual(await ledger(holdUser.id), heldWallet, 'hold settlement must not debit the wallet');
    assert.equal((await listKeys(holdUser.token)).find((key) => key.id === holdKey.id)?.used_quota, PRO_ACTUAL);

    const cancelledPro = await cancel(holdPro.id);
    assert.equal(cancelledPro.status, 'cancelled');
    assert.equal((await me(holdUser.token)).group, 'default', 'cancelling the only pack restores the baseline group');
    assert.equal((await self(holdUser.token)).tier, 'default');
    const rebought = await buyOk(holdUser.token, PRO_PLAN_ID);
    assert.notEqual(rebought.id, holdPro.id, 'cancelled pack must allow a fresh pack');
    assert.equal(rebought.end_time - rebought.start_time, PERIOD);
    assert.equal(rebought.amount_total, PRO_ESTIMATE);
    assert.equal((await me(holdUser.token)).group, PRO_GROUP);
    assert.equal(String((await ledger(holdUser.id)).available_quota), String(20_000 - 2 * WALLET_PURCHASE));
    log('PASS — full pack hold is Unsettled (not exhausted), releases once, and cancel/no-balance restores group and admits repurchase');

    // ── 3b. 实际用尽后可再购（drain model：预估=实扣=1 额度/次） ───────────
    await configurePackPlans({ plusTotal: 4600, proTotal: 5 });
    const drainUser = await createUser('exhaust');
    const drainKey = await createKey(drainUser.token, 'accept-drain');
    const drainPro = await buyOk(drainUser.token, PRO_PLAN_ID);
    assert.equal(drainPro.amount_total, 5);
    for (let index = 0; index < 5; index++) {
      const reply = await sendChat(drainKey, { model: DRAIN_MODEL, content: `accept drain ${index}` });
      assert.ok(reply.ok, `drain request ${index + 1}: HTTP ${reply.status}`);
    }
    const drainState = await waitSelf(drainUser.token, (value) => {
      const item = findSub(value.items, drainPro.id);
      return item?.amount_used === 5 && (item?.amount_reserved ?? 0) === 0;
    }, 'drain exhausts the pack exactly');
    assert.equal(drainState.items.length, 1);
    let drainRows = [];
    for (let attempt = 0; attempt < 60; attempt++) {
      drainRows = await logRows(drainUser.id, DRAIN_MODEL);
      if (drainRows.filter((item) => item.status_code === 200).length >= 5) break;
      await delay(100);
    }
    assert.equal(drainRows.filter((item) => item.status_code === 200).length, 5, 'five successful drain rows');
    assert.ok(drainRows.filter((item) => item.status_code === 200).every((item) => item.cost === 1),
      'each drain request settles exactly 1 quota at the pack rate');
    assert.equal((await listKeys(drainUser.token)).find((key) => key.id === drainKey.id)?.used_quota, 5);
    const afterDrain = await buyOk(drainUser.token, PRO_PLAN_ID);
    assert.notEqual(afterDrain.id, drainPro.id, 'actually exhausted pack allows a new same-plan pack');
    assert.equal(afterDrain.amount_total, 5);
    assert.equal(afterDrain.end_time - afterDrain.start_time, PERIOD);
    assert.equal((await me(drainUser.token)).group, PRO_GROUP);
    const drainWallet = await ledger(drainUser.id);
    assert.equal(String(drainWallet.available_quota), String(20_000 - 2 * WALLET_PURCHASE));
    log('PASS — actually exhausted pack (real requests) keeps group and admits a new same-plan 30-day pack');
    await configurePackPlans({ plusTotal: 4600, proTotal: 3800 });

    // ── 4. 旧按次月卡并存：用户级按次优先，包不动，月卡期限/额度不变 ──────
    const cardUser = await createUser('old-card');
    const card = await bind(cardUser.id, CARD_PLAN_ID);
    assert.equal(card.plan_id, CARD_PLAN_ID);
    assert.equal(card.billing_mode, 'count');
    assert.equal((await me(cardUser.token)).group, PLUS_GROUP);
    const cardPlus = await bind(cardUser.id, PLUS_PLAN_ID);
    assert.equal(cardPlus.plan_id, PLUS_PLAN_ID);
    assert.equal((await me(cardUser.token)).group, PLUS_GROUP);
    const cardKey = await createKey(cardUser.token, 'accept-old-card');
    const cardSeen = new Set();
    const beforeCard = await self(cardUser.token);
    const cardBefore = findSub(beforeCard.items, card.id);
    const plusBefore = findSub(beforeCard.items, cardPlus.id);
    const cardReply = await sendChat(cardKey, { content: 'accept count card coexist' });
    assert.ok(cardReply.ok, `count-card request: HTTP ${cardReply.status}`);
    const [cardRow] = await waitNewLogs(cardUser.id, MODEL, cardSeen, 1, 'old count card charge');
    assert.equal(cardRow.cost, FLAT_COUNT, 'active count subscription uses the legacy count flat charge');
    const afterCard = await self(cardUser.token);
    const cardAfter = findSub(afterCard.items, card.id);
    const plusAfter = findSub(afterCard.items, cardPlus.id);
    assert.equal(cardAfter.amount_used, FLAT_COUNT);
    assert.equal(cardAfter.amount_total, cardBefore.amount_total);
    assert.equal(cardAfter.end_time, cardBefore.end_time, 'old month card end time must not change');
    assert.equal(plusAfter.amount_used, 0, 'Plus pack must not be debited while old count card is active');
    assert.equal(plusAfter.amount_total, plusBefore.amount_total);
    assert.equal(plusAfter.end_time, plusBefore.end_time);
    assert.equal(plusAfter.amount_reserved ?? 0, 0);
    assert.equal((await listKeys(cardUser.token)).find((key) => key.id === cardKey.id)?.used_quota, FLAT_COUNT);
    assert.equal(String((await ledger(cardUser.id)).available_quota), '20000', 'count card usage must not debit wallet');
    assert.equal(afterCard.tier, 'plus');

    const cancelledCard = await cancel(card.id);
    assert.equal(cancelledCard.status, 'cancelled');
    assert.equal((await me(cardUser.token)).group, PLUS_GROUP, 'remaining Plus pack keeps its group after card cancel');
    const cancelledCardPlus = await cancel(cardPlus.id);
    assert.equal(cancelledCardPlus.status, 'cancelled');
    assert.equal((await me(cardUser.token)).group, 'default', 'all packs ended restores the baseline group');
    assert.equal((await self(cardUser.token)).tier, 'default');
    log('PASS — old count month card coexists unchanged and takes count precedence; packs untouched and group restores after both end');

    // ── 5. 失败不残留、并发在途预占、成功只扣一次、钱包/Key/账单一致 ──────
    await configurePackPlans({ plusTotal: 9200, proTotal: 3800 });
    const waveUser = await createUser('wave');
    const waveKey = await createKey(waveUser.token, 'accept-wave');
    const wavePlus = await buyOk(waveUser.token, PLUS_PLAN_ID);
    assert.equal(wavePlus.amount_total, 9200);
    assert.equal((await me(waveUser.token)).group, PLUS_GROUP);
    const waveWalletBefore = await ledger(waveUser.id);
    assert.equal(String(waveWalletBefore.available_quota), String(20_000 - WALLET_PURCHASE));
    assert.deepEqual(purchaseDeltas(waveWalletBefore), [String(-WALLET_PURCHASE)]);

    const failed = await sendChat(waveKey, { model: FAIL_MODEL, content: 'fixture: usage-pack fail' });
    assert.equal(failed.ok, false, 'upstream failure must not return 2xx');
    await delay(150);
    let waveState = await waitSelf(waveUser.token, (value) => {
      const item = findSub(value.items, wavePlus.id);
      return item?.amount_used === 0 && (item?.amount_reserved ?? 0) === 0;
    }, 'failed request releases its reservation');
    assert.equal(waveState.items.length, 1);
    assert.equal((await listKeys(waveUser.token)).find((key) => key.id === waveKey.id)?.used_quota, 0);
    assert.deepEqual(await ledger(waveUser.id), waveWalletBefore, 'failed request must not debit wallet');
    assert.equal((await fixtureCounts()).fail >= 1, true, 'failure fixture must have reached upstream');
    // The client retries after the failed attempt: the retry succeeds and is charged once.
    const waveSeen = new Set();
    const retryReply = await sendChat(waveKey, { content: 'accept retry after failure' });
    assert.ok(retryReply.ok, `retry after failure: HTTP ${retryReply.status}`);
    const [retryRow] = await waitNewLogs(waveUser.id, MODEL, waveSeen, 1, 'retry-after-failure charge');
    assert.equal(retryRow.cost, PLUS_ACTUAL, 'retry after failure is charged exactly once');
    waveState = await waitSelf(waveUser.token, (value) => {
      const item = findSub(value.items, wavePlus.id);
      return item?.amount_used === PLUS_ACTUAL && (item?.amount_reserved ?? 0) === 0;
    }, 'retry after failure settles once');

    const holdA = sendChat(waveKey, { content: 'fixture: usage-pack hold concurrent A' });
    const holdB = sendChat(waveKey, { content: 'fixture: usage-pack hold concurrent B' });
    waveState = await waitSelf(waveUser.token, (value) => {
      const item = findSub(value.items, wavePlus.id);
      return item?.amount_used === PLUS_ACTUAL + 2 * PLUS_ESTIMATE
        && (item?.amount_reserved ?? 0) === 2 * PLUS_ESTIMATE;
    }, 'two concurrent holds occupy the rest of the pack together');
    await waitFixture((counts) => counts.pending === 2, 'two upstream calls held in flight');
    const third = await sendChat(waveKey, { content: 'accept concurrent third overflow' });
    assert.equal(third.status, 402, `third concurrent request beyond pack capacity must be rejected: HTTP ${third.status}`);
    assert.equal(third.body?.error?.code ?? third.body?.error, 'insufficient_quota');
    const stillHeld = await self(waveUser.token);
    assert.equal(findSub(stillHeld.items, wavePlus.id)?.amount_reserved, 2 * PLUS_ESTIMATE,
      'rejected concurrent request must not alter existing holds');
    await releaseHolds();
    const [replyA, replyB] = await Promise.all([holdA, holdB]);
    assert.ok(replyA.ok && replyB.ok, `concurrent held requests: HTTP ${replyA.status}/${replyB.status}`);
    const waveRows = await waitNewLogs(waveUser.id, MODEL, waveSeen, 2, 'concurrent success charges');
    assert.deepEqual(waveRows.map((item) => item.cost).sort((a, b) => a - b), [PLUS_ACTUAL, PLUS_ACTUAL]);
    waveState = await waitSelf(waveUser.token, (value) => {
      const item = findSub(value.items, wavePlus.id);
      return item?.amount_used === 3 * PLUS_ACTUAL && (item?.amount_reserved ?? 0) === 0;
    }, 'concurrent holds settle once each without residue');
    assert.equal((await listKeys(waveUser.token)).find((key) => key.id === waveKey.id)?.used_quota,
      3 * PLUS_ACTUAL);
    const waveWalletAfter = await ledger(waveUser.id);
    assert.equal(String(waveWalletAfter.available_quota), String(20_000 - WALLET_PURCHASE));
    assert.equal(waveWalletAfter.book_balance_quota, waveWalletAfter.available_quota,
      'wallet holds must close after pack-only requests');
    assert.deepEqual(walletUsageDeltas(waveWalletAfter), []);
    assert.deepEqual(await ledger(waveUser.id), waveWalletBefore);
    const waveLogsTotal = (await logRows(waveUser.id, MODEL))
      .filter((item) => item.status_code === 200)
      .reduce((sum, item) => sum + Number(item.cost), 0);
    assert.equal(waveLogsTotal, 3 * PLUS_ACTUAL, 'success logs must equal pack and key usage');
    log('PASS — failed request leaves no hold/debit; retry charges once; concurrent holds admit only within capacity and settle exactly once with matching wallet/key/logs');
    await configurePackPlans({ plusTotal: 4600, proTotal: 3800 });

    // ── 6. 分组进入/换档/回退与管理员手动改组保护 ─────────────────────────
    const groupUser = await createUser('groups');
    const groupPlus = await buyOk(groupUser.token, PLUS_PLAN_ID);
    assert.equal(groupPlus.amount_total, 4600);
    assert.equal((await me(groupUser.token)).group, PLUS_GROUP);
    assert.equal((await self(groupUser.token)).tier, 'plus');
    const groupPlusBefore = findSub((await self(groupUser.token)).items, groupPlus.id);
    await delay(1100);
    const groupPro = await buyOk(groupUser.token, PRO_PLAN_ID);
    assert.equal(groupPro.amount_total, 3800);
    assert.equal((await me(groupUser.token)).group, PRO_GROUP);
    assert.equal((await self(groupUser.token)).tier, 'pro');
    const groupPlusAfter = findSub((await self(groupUser.token)).items, groupPlus.id);
    assert.deepEqual([
      groupPlusAfter.amount_total, groupPlusAfter.amount_used,
      groupPlusAfter.start_time, groupPlusAfter.end_time,
    ], [
      groupPlusBefore.amount_total, groupPlusBefore.amount_used,
      groupPlusBefore.start_time, groupPlusBefore.end_time,
    ], 'cross-tier purchase must not merge or extend the existing pack');
    assert.equal((await cancel(groupPro.id)).status, 'cancelled');
    assert.equal((await me(groupUser.token)).group, PLUS_GROUP, 'cancelling Pro falls back to the active Plus pack');
    assert.equal((await self(groupUser.token)).tier, 'plus');
    assert.equal((await cancel(groupPlus.id)).status, 'cancelled');
    assert.equal((await me(groupUser.token)).group, 'default');
    assert.equal((await self(groupUser.token)).tier, 'default');

    const manualUser = await createUser('manual-group');
    const manualPack = await buyOk(manualUser.token, PLUS_PLAN_ID);
    assert.equal((await me(manualUser.token)).group, PLUS_GROUP);
    const manualEdit = await request('PUT', `/api/users/${encodeURIComponent(manualUser.id)}`, {
      group: MANUAL_GROUP,
    }, adminToken);
    assert.ok(manualEdit.ok && manualEdit.body?.success === true, `manual group edit: HTTP ${manualEdit.status}`);
    assert.equal((await me(manualUser.token)).group, MANUAL_GROUP);
    await cancel(manualPack.id);
    assert.equal((await me(manualUser.token)).group, MANUAL_GROUP,
      'cancelling a pack must not overwrite an administrator manual group change');
    assert.equal((await self(manualUser.token)).tier, 'default');
    log('PASS — group enters by pack, falls back across overlapping tiers, and preserves manual administrator changes');

    // ── 7. 钱包自动续费：报价、授权、换目标确认、不随购包转移、单人一条 ───
    const renewUser = await createUser('auto-renew');
    const renewPlus = await buyOk(renewUser.token, PLUS_PLAN_ID);
    const renewPlusWallet = await ledger(renewUser.id);
    assert.deepEqual(purchaseDeltas(renewPlusWallet), [String(-WALLET_PURCHASE)]);
    const getRenew = async () => {
      const result = await request('GET', '/api/subscription/auto-renew', undefined, renewUser.token);
      assert.ok(result.ok && result.body?.success === true,
        `GET auto-renew: HTTP ${result.status} ${errorText(result)}`);
      return result.body;
    };
    let renewal = await getRenew();
    assert.equal(renewal.data, null);
    assert.equal(renewal.quotes.length, 1, 'only the paid active pack is offered for auto-renew');
    const plusQuote = renewal.quotes[0];
    assert.deepEqual([plusQuote.plan_id, plusQuote.subscription_id, plusQuote.amount_quota, plusQuote.amount_cny,
      plusQuote.next_due_at], [PLUS_PLAN_ID, renewPlus.id, WALLET_PURCHASE, 1, renewPlus.end_time]);
    assert.ok(typeof plusQuote.terms_revision === 'string' && plusQuote.terms_revision.length > 0);
    const putRenew = (body) => request('PUT', '/api/subscription/auto-renew', body, renewUser.token);
    const enabledRenew = await putRenew({
      enabled: true, subscription_id: plusQuote.subscription_id,
      amount_quota: plusQuote.amount_quota, amount_cny: plusQuote.amount_cny,
      terms_revision: plusQuote.terms_revision,
    });
    assert.ok(enabledRenew.ok && enabledRenew.body?.success === true,
      `enable auto-renew: HTTP ${enabledRenew.status} ${errorText(enabledRenew)}`);
    assert.equal(enabledRenew.body.data.enabled, true);
    assert.equal(enabledRenew.body.data.subscription_id, renewPlus.id);
    assert.match(String(enabledRenew.body.data.consent_revision), /^\d+$/);
    renewal = await getRenew();
    assert.equal(renewal.data.subscription_id, renewPlus.id);
    assert.equal(renewal.data.enabled, true);
    assert.equal(Array.isArray(renewal.data), false, 'one consent object per user');

    await delay(1100);
    const renewPro = await buyOk(renewUser.token, PRO_PLAN_ID);
    renewal = await getRenew();
    assert.equal(renewal.data.subscription_id, renewPlus.id,
      'buying another tier must not silently transfer the auto-renew consent');
    assert.equal(renewal.quotes.length, 2);
    const proQuote = renewal.quotes.find((quote) => quote.subscription_id === renewPro.id);
    assert.ok(proQuote && proQuote.plan_id === PRO_PLAN_ID && proQuote.amount_quota === WALLET_PURCHASE);

    const switchBody = {
      enabled: true, subscription_id: proQuote.subscription_id,
      amount_quota: proQuote.amount_quota, amount_cny: proQuote.amount_cny,
      terms_revision: proQuote.terms_revision,
    };
    const missingReplace = await putRenew(switchBody);
    assert.equal(missingReplace.status, 409, 'switching an enabled target requires explicit replacement confirmation');
    assert.equal((await getRenew()).data.subscription_id, renewPlus.id);
    const wrongReplace = await putRenew({ ...switchBody, replaces: {
      subscription_id: renewPlus.id, consent_revision: '999',
    } });
    assert.equal(wrongReplace.status, 409, 'stale consent revision must be rejected');
    assert.equal((await getRenew()).data.subscription_id, renewPlus.id);
    const switched = await putRenew({ ...switchBody, replaces: {
      subscription_id: renewPlus.id, consent_revision: String(renewal.data.consent_revision),
    } });
    assert.ok(switched.ok && switched.body?.success === true,
      `confirmed target switch: HTTP ${switched.status} ${errorText(switched)}`);
    assert.equal(switched.body.data.subscription_id, renewPro.id);
    assert.equal(switched.body.data.enabled, true);
    assert.notEqual(String(switched.body.data.consent_revision), String(renewal.data.consent_revision));
    renewal = await getRenew();
    assert.equal(renewal.data.subscription_id, renewPro.id);
    const disabled = await putRenew({ enabled: false });
    assert.ok(disabled.ok && disabled.body?.success === true);
    assert.equal(disabled.body.data.enabled, false);
    assert.equal((await getRenew()).data.enabled, false);
    const renewWallet = await ledger(renewUser.id);
    assert.equal(String(renewWallet.available_quota), String(20_000 - 2 * WALLET_PURCHASE),
      'enabling/disabling auto-renew must not debit the wallet before expiry');
    assert.deepEqual(purchaseDeltas(renewWallet), [String(-WALLET_PURCHASE), String(-WALLET_PURCHASE)]);
    log('PASS — auto-renew quotes/opt-in/one consent/replacement revision/switch confirmation/no silent transfer/disable');

    // ── 8. 套餐 API 形状（usage_pack_ratio）与冲突 API 管理边界 ────────────
    const publicPlans = await data('GET', '/api/subscription/plans', undefined, renewUser.token);
    const shownPlus = publicPlans.find((plan) => plan.id === PLUS_PLAN_ID);
    const shownPro = publicPlans.find((plan) => plan.id === PRO_PLAN_ID);
    assert.deepEqual([
      shownPlus?.duration_unit, shownPlus?.duration_value, shownPlus?.usage_pack_ratio,
      shownPlus?.block_same_plan_overlap, shownPlus?.allow_wallet_overflow, shownPlus?.membership_tier,
    ], ['day', 30, 0.85, true, false, null]);
    assert.deepEqual([shownPro?.usage_pack_ratio, shownPro?.duration_value], [0.7225, 30]);

    const anonConflicts = await request('GET', '/api/pricing/conflicts', undefined, '');
    assert.ok([401, 403].includes(anonConflicts.status), 'pricing conflicts listing must be admin-only');
    const userConflicts = await request('GET', '/api/pricing/conflicts', undefined, renewUser.token);
    assert.ok([401, 403].includes(userConflicts.status), 'ordinary users cannot list price conflicts');
    const conflicts = await data('GET', '/api/pricing/conflicts', undefined, adminToken);
    assert.ok(Array.isArray(conflicts.conflicts), 'conflict listing returns a conflicts array');
    const anonResolve = await request('POST', '/api/pricing/conflicts/resolve', {
      model: 'accept-unused', keep_model_name: 'accept-unused',
      expected_snapshot_sha256: '0'.repeat(64),
    }, '');
    assert.ok([401, 403].includes(anonResolve.status), 'conflict resolve must be admin-only');
    const anonRollback = await request('POST', '/api/pricing/conflicts/rollback', {
      audit_id: 'none', expected_snapshot_sha256: '0'.repeat(64),
    }, '');
    assert.ok([401, 403].includes(anonRollback.status), 'conflict rollback must be admin-only');
    log('PASS — subscription plan shape exposes exact pack ratio/30 days/flags; pricing conflict API is admin-only');
  } finally {
    try { await releaseHolds(); } catch { /* mock may already be gone */ }
    for (const id of [PLUS_PLAN_ID, PRO_PLAN_ID]) {
      const snapshot = originalPlans.find((plan) => plan.id === id);
      if (!snapshot) continue;
      await request('POST', '/api/plans', {
        id: snapshot.id, name: snapshot.name, price: snapshot.price ?? 1,
        quota: snapshot.quota ?? 0, duration_days: snapshot.duration_days ?? 30,
        group: snapshot.group || 'default', allowed_models: snapshot.allowed_models ?? [],
        description: snapshot.description ?? '', enabled: snapshot.enabled !== false,
        plan_type: snapshot.plan_type || 'subscription',
        duration_unit: snapshot.duration_unit || 'day', duration_value: snapshot.duration_value ?? 30,
        custom_seconds: snapshot.custom_seconds ?? 0, total_amount: snapshot.total_amount,
        quota_reset_period: snapshot.quota_reset_period || 'never',
        quota_reset_custom_seconds: snapshot.quota_reset_custom_seconds ?? 0,
        allow_balance_pay: snapshot.allow_balance_pay !== false,
        allow_wallet_overflow: snapshot.allow_wallet_overflow !== false,
        max_purchase_per_user: snapshot.max_purchase_per_user ?? 0,
        block_same_plan_overlap: snapshot.block_same_plan_overlap === true,
        upgrade_group: snapshot.upgrade_group || '', downgrade_group: snapshot.downgrade_group || '',
        sort_order: snapshot.sort_order ?? 0, billing_mode: snapshot.billing_mode || 'token',
      }, adminToken).catch(() => {});
    }
    await request('POST', '/api/plans', { ...cardPlanBody, enabled: false }, adminToken).catch(() => {});
    for (const channel of [mainChannel, failChannel]) {
      await request('PATCH', `/api/channels/${encodeURIComponent(channel.id)}`, { status: 'disabled' }, adminToken)
        .catch(() => {});
    }
  }
}
