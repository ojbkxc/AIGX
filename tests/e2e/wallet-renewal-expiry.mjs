// Real scheduler against CI's disposable SQLite gateway. Seed only a prior
// subscription date and the interrupted top-up's pre-finalization order state.
// The original deposit receipt and journals are created by the real server.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

export async function verifyWalletRenewalExpiry({ workdir, dataDir, base, original, stop, restart, fixture, topUpRecovery, log }) {
  assert.ok(path.basename(workdir).startsWith('aigx-browser-e2e-'));
  assert.equal(dataDir, path.join(workdir, 'data'));
  assert.equal(new URL(base).hostname, '127.0.0.1');
  const dbFile = path.join(dataDir, 'data', 'aigx.db');
  assert.ok(fs.existsSync(dbFile), 'CI fixture database must already exist');

  const { userId, subscriptionId, planId, debit, grant, cny } = fixture;
  const userKey = `user:${userId}`;
  const subKey = `usersub:${subscriptionId}`;
  const walletPrefix = `wallet_event:v1:${Buffer.from(userId, 'utf8').toString('hex')}:%`;

  const recoveryUserKey = `user:${topUpRecovery.userId}`;
  const recoveryOrderKey = `order:${topUpRecovery.tradeNo}`;
  const recoveryWalletPrefix = `wallet_event:v1:${Buffer.from(topUpRecovery.userId, 'utf8').toString('hex')}:%`;

  const withDb = (readOnly, action) => {
    const db = new DatabaseSync(dbFile, { readOnly });
    try {
      db.exec('PRAGMA busy_timeout=3000');
      return action(db);
    } finally {
      db.close();
    }
  };
  const get = (db, key) => {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
    assert.ok(row, 'expected fixture record in SQLite');
    return JSON.parse(row.value);
  };
  const rows = (db, prefix) => db.prepare('SELECT value FROM kv WHERE key LIKE ?').all(prefix)
    .map((row) => JSON.parse(row.value));
  const observe = (db) => ({
    user: get(db, userKey),
    subscriptions: rows(db, 'usersub:%').filter((x) => x.user_id === userId && x.plan_id === planId),
    orders: rows(db, 'suborder:%').filter((x) => x.user_id === userId && x.plan_id === planId),
    purchases: rows(db, walletPrefix).filter((x) => x.kind === 'subscription_purchase'),
    recoveryOrder: get(db, recoveryOrderKey),
    recoveryUser: get(db, recoveryUserKey),
    recoveryLedger: rows(db, recoveryWalletPrefix)
      .filter(x => x.kind === 'topup' && x.reference === topUpRecovery.tradeNo),
  });
  const shutdown = async (child) => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      stop(child);
      await exited;
    }
  };

  await shutdown(original);
  const old = withDb(false, (db) => {
    const snapshot = observe(db);
    const sub = get(db, subKey);
    const consent = snapshot.user.auto_renew;
    assert.equal(sub.user_id, userId);
    assert.equal(sub.plan_id, planId);
    assert.equal(consent.status, 'enabled');
    assert.equal(consent.subscription_id, subscriptionId);
    assert.equal(consent.next_due_at, sub.end_time);
    assert.equal(consent.amount_quota, debit);
    assert.ok(sub.end_time > Math.floor(Date.now() / 1000), 'must begin with a non-expired fixture');
    assert.equal(snapshot.subscriptions.length, 1, 'no early provisioning');
    assert.equal(snapshot.orders.length, 1, 'no early renewal order');
    assert.equal(snapshot.user.quota - snapshot.user.used_quota, fixture.preRenewBalance, 'no early wallet debit');
    // A long outage must not back-bill each missed period.
    const past = Math.floor(Date.now() / 1000) - 40 * 86400;
    sub.start_time = past - 30 * 86400;
    sub.end_time = past;
    consent.next_due_at = past;
    db.exec('BEGIN IMMEDIATE');
    const update = db.prepare('UPDATE kv SET value = ? WHERE key = ?');
    assert.equal(update.run(JSON.stringify(sub), subKey).changes, 1);
    assert.equal(update.run(JSON.stringify(snapshot.user), userKey).changes, 1);
    const recovered = snapshot.recoveryOrder;
    assert.equal(recovered.status, 'paid');
    assert.equal(recovered.user_id, topUpRecovery.userId);
    assert.equal(recovered.credited_quota, topUpRecovery.quota);
    assert.equal(snapshot.recoveryUser.topup_receipts[topUpRecovery.tradeNo], topUpRecovery.quota);
    assert.equal(snapshot.recoveryLedger.length, 1);
    assert.ok(!recovered.pending_cashback && !recovered.pending_settlement);
    // Reconstruct the narrow interruption after the real wallet credit.
    // Do not change the user, paid evidence, receipt or any wallet ledger row.
    const interrupted = {
      ...recovered, status: 'pending', credited_quota: null, paid_time: null,
      pending_settlement: { quota: topUpRecovery.quota, cashback: null },
    };
    assert.equal(update.run(JSON.stringify(interrupted), recoveryOrderKey).changes, 1);
    db.exec('COMMIT');
    return snapshot;
  });

  const waitForRun = async (child, offset) => {
    const expiry = Date.now() + 135_000; // startup delay + one full cron interval + CI slack
    while (Date.now() < expiry) {
      assert.equal(child.exitCode, null, 'restarted fixture exited before its renewal tick');
      const tail = fs.readFileSync(path.join(workdir, 'server.log')).subarray(offset).toString();
      const lines = tail.split('\n');
      const finished = (task) => lines.some((line) => line.includes(task) &&
        (line.includes('scheduled task completed') || line.includes('scheduled task idle')));
      if (finished('subscription-wallet-renewal') && finished('referral-cashback-retry')) return;
      await delay(1000);
    }
    throw new Error('wallet renewal or top-up scheduler did not complete its tick');
  };

  const runAndObserve = async () => {
    const offset = fs.statSync(path.join(workdir, 'server.log')).size;
    const child = restart();
    try {
      await waitForRun(child, offset);
      return withDb(true, observe);
    } finally {
      await shutdown(child);
    }
  };

  const after = await runAndObserve();
  assert.equal(after.user.quota, old.user.quota - debit);
  assert.equal(after.subscriptions.length, 2, 'one new subscription entitlement');
  assert.equal(after.orders.length, 2, 'one new subscription order');
  assert.equal(after.purchases.length, old.purchases.length + 1, 'one new wallet ledger event');
  const newSub = after.subscriptions.find((s) => s.id !== subscriptionId);
  const order = after.orders.find((s) => s.order_type === 'renew');
  const ledger = after.purchases.find((x) => x.reference === order?.order_no);
  assert.ok(order && ledger);
  assert.equal(order.status, 'paid');
  assert.equal(order.amount, cny);
  assert.equal(ledger.delta_quota, String(-debit));
  assert.equal(newSub.amount_total, grant);
  assert.equal(newSub.membership_tier ?? null, fixture.tier, 'renewal preserves the originally purchased tier');
  assert.equal(after.user.group, old.user.group, 'membership must not alter stored billing group');
  assert.equal(newSub.amount_used, 0);
  assert.equal(newSub.end_time - newSub.start_time, 30 * 86400);
  assert.equal(after.user.auto_renew.subscription_id, newSub.id);
  assert.equal(after.user.auto_renew.next_due_at, newSub.end_time);
  assert.equal(after.user.auto_renew.status, 'enabled');
  const receipts = Object.entries(after.user.balance_purchases).filter(([id]) => id.startsWith('autor-'));
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0][1].completed, true);
  assert.equal(receipts[0][1].subscription.id, newSub.id);

  const replay = await runAndObserve();
  assert.equal(replay.user.quota, after.user.quota, 'restart cannot debit the same cycle again');
  assert.equal(replay.subscriptions.length, after.subscriptions.length);
  assert.equal(replay.orders.length, after.orders.length);
  assert.equal(replay.purchases.length, after.purchases.length);
  assert.equal(replay.user.auto_renew.next_due_at, after.user.auto_renew.next_due_at);
  for (const result of [after, replay]) {
    assert.equal(result.recoveryOrder.status, 'paid');
    assert.equal(result.recoveryOrder.credited_quota, topUpRecovery.quota);
    assert.ok(!result.recoveryOrder.pending_settlement);
    assert.equal(result.recoveryUser.quota, old.recoveryUser.quota, 'do not add wallet credit on recovery');
    assert.equal(result.recoveryUser.topup_receipts[topUpRecovery.tradeNo], topUpRecovery.quota);
    assert.deepEqual(result.recoveryLedger, old.recoveryLedger, 'do not duplicate the existing ledger credit');
  }
  log('PASS — 已入账充值在重启后只补订单状态，不重复增加钱包额度或流水');
  log('PASS — 到期实际续费：一笔额度扣款、一张已付订单、一套新权益；重启后不重复扣');
}
