import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { openLocalDb } from '../scripts/local-db.mjs';
import { loadKeys } from '../src/auth.mjs';
import { createApp } from '../src/server.mjs';
import { addDays, daysToReconcile, verifyMarket } from '../src/service.mjs';

const DAY = '2026-12-10';
const keys = { trader: 't'.repeat(32), risk: 'r'.repeat(32), operator: 'o'.repeat(32) };
const investments = [{ account_id: 'ann', paid_cents: 12_000_000 }, { account_id: 'ben', paid_cents: 8_000_000 }];
const round = { round_id: 'round-1', name: 'Demo AI Co', share_bps: 1_000, repayment_cap_cents: 24_000_000, matures_on: '2028-08-01', investments };

async function setup(t, { open = true, monitor = null } = {}) {
  const db = await openLocalDb();
  const app = createApp({ db, keys, monitor }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(async () => {
    app.closeAllConnections();
    await new Promise((resolve) => app.close(resolve));
    await db.end();
  });
  const [ann, ben, cat] = ['ann', 'ben', 'cat'].map((id) => ({ id, role: 'trader' }));
  const operator = { id: 'op-1', role: 'operator' };
  const risk = { id: 'risk-1', role: 'risk' };
  const call = async (who, method, path, body, expected = 200) => {
    const res = await fetch(`http://127.0.0.1:${app.address().port}/v1${path}`, {
      method,
      headers: who ? { authorization: `Bearer ${keys[who.role]}`, 'x-actor-id': who.id } : {},
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    });
    const data = await res.json();
    assert.equal(res.status, expected, `${path}: ${JSON.stringify(data)}`);
    return data;
  };
  const { market } = await call(operator, 'POST', '/markets', round);
  const base = `/markets/${market.id}`;
  if (open) {
    for (const period of ['2026-08', '2026-09', '2026-10', '2026-11']) await call(operator, 'POST', `${base}/reconcile`, { period, paid: true, amount_cents: 1_750_000 });
    await call(operator, 'POST', `${base}/open`, { pool_size_cents: 6_000_000, first_loss_cents: 1_200_000 });
    await db.query(
      `INSERT INTO pool_revenue_readings (market_id, day, amount_cents, source, recorded_by)
       SELECT $1, d::date, 566667, 'test', 'op-1' FROM generate_series('2026-10-01'::date, '2026-12-28'::date, interval '1 day') d`, [market.id]);
    await call(operator, 'POST', `${base}/simulated-cash`, { account_id: 'cat', amount_cents: 5_000_000 });
  }
  const order = (who, side, face_cents, limit_e4, client_key = `${side}-${face_cents}-${limit_e4}`, expected = 200) =>
    call(who, 'POST', `${base}/orders`, { side, face_cents, limit_e4, client_key }, expected);
  const run = (day = DAY, expected = 200) => call(operator, 'POST', `${base}/run`, { day }, expected);
  const consistent = async () => assert.deepEqual(await verifyMarket(db, market.id), { ok: true, problems: [] });
  return { db, call, base, order, run, consistent, ann, ben, cat, operator, risk, marketId: market.id };
}

test('paid investments become units, and the pool opens only after three on-time payments', async (t) => {
  const x = await setup(t, { open: false });
  assert.equal((await x.call(x.ann, 'GET', x.base)).my.face_cents, 14_400_000);
  assert.equal((await x.call(x.ben, 'GET', x.base)).my.face_cents, 9_600_000);
  await x.order(x.ann, 'sell', 100, 5_000, 'k', 409);
  await x.call(x.operator, 'POST', `${x.base}/reconcile`, { period: '2026-08', paid: true, amount_cents: 1_000_000 });
  await x.call(x.operator, 'POST', `${x.base}/reconcile`, { period: '2026-09', paid: true, amount_cents: 1_000_000 });
  await x.call(x.operator, 'POST', `${x.base}/open`, { pool_size_cents: 6_000_000, first_loss_cents: 1_200_000 }, 409);
  await x.consistent();
});

test('one day end to end: people first, pool second, money and units add up', async (t) => {
  const x = await setup(t);
  await x.order(x.ann, 'sell', 300_000, 8_000);
  await x.order(x.cat, 'buy', 100_000, 9_000);
  const { run, trades } = await x.run();
  assert.deepEqual([run.sell_e4, run.buy_e4, run.unpaid_cents], [9_044, 8_179, 17_000_000]);
  assert.deepEqual([run.matched_cents, run.pool_bought_cents], [100_000, 170_000]);
  assert.equal(trades.length, 2);
  const ann = (await x.call(x.ann, 'GET', x.base)).my;
  assert.equal(ann.orders[0].status, 'partial');
  assert.equal(ann.orders[0].filled_face_cents, 270_000);
  assert.deepEqual(ann.holdbacks, [{ amount_cents: 20_856, release_on: '2027-01-24' }]);
  assert.equal((await x.call(x.cat, 'GET', x.base)).my.face_cents, 100_000);
  await x.consistent();

  // Running the same day again changes nothing.
  const again = await x.run();
  assert.equal(again.idempotent, true);
  assert.deepEqual(again.run, run);
  await x.run(addDays(DAY, -1), 409);
  await x.run('2999-01-01', 400);
});

test('two simultaneous runs of one day settle once', async (t) => {
  const x = await setup(t);
  await x.order(x.ann, 'sell', 100_000, 8_000);
  const results = await Promise.all([x.run(), x.run()]);
  assert.deepEqual(results.map((r) => r.idempotent).sort(), [false, true]);
  assert.equal((await x.db.query('SELECT COUNT(*)::int AS n FROM pool_trades', [])).rows[0].n, 1);
  await x.consistent();
});

test('orders cannot exceed holdings, face both ways, or reuse a key; cancelling frees the balance', async (t) => {
  const x = await setup(t);
  const { order } = await x.order(x.ann, 'sell', 10_000_000, 8_000, 'one');
  assert.equal((await x.order(x.ann, 'sell', 10_000_000, 8_000, 'one')).idempotent, true);
  await x.order(x.ann, 'sell', 10_000_000, 7_000, 'one', 409);
  await x.order(x.ann, 'sell', 1_000_000, 8_000, 'two', 409);
  await x.order(x.ann, 'buy', 100, 9_000, 'three', 409);
  await x.order(x.cat, 'buy', 6_000_000, 9_000, 'four', 409);
  await x.call(x.ben, 'POST', `/orders/${order.id}/cancel`, {}, 404);
  await x.call(x.ann, 'POST', `/orders/${order.id}/cancel`, {});
  await x.order(x.ann, 'sell', 1_000_000, 8_000, 'two');
});

test('a missed payment stops everything until it is made up; default keeps the holdback', async (t) => {
  const x = await setup(t);
  await x.order(x.ann, 'sell', 100_000, 8_000);
  await x.run();
  const missed = await x.call(x.operator, 'POST', `${x.base}/reconcile`, { period: '2026-12', paid: false });
  assert.deepEqual([missed.market.status, missed.market.trust_e4], ['late', 9_800]);
  await x.order(x.ann, 'sell', 100_000, 8_000, 'late', 409);
  assert.deepEqual((await x.run('2026-12-11')).run.reasons, ['company_late']);

  const cured = await x.call(x.operator, 'POST', `${x.base}/reconcile`, { period: '2026-12', paid: true, amount_cents: 1_700_000 });
  assert.deepEqual([cured.market.status, cured.market.trust_e4, cured.market.unpaid_cents], ['open', 9_800, 15_300_000]);
  await x.call(x.operator, 'POST', `${x.base}/reconcile`, { period: '2026-12', paid: true, amount_cents: 1 }, 409);
  await x.consistent();

  await x.call(x.operator, 'POST', `${x.base}/default`, { reason: 'test' }, 409);
  await x.db.query("INSERT INTO pool_reconciliations (market_id, period, status, recorded_by) VALUES ($1, '2026-07', 'missed', $2)", [x.marketId, 'op-1']);
  await x.db.query("UPDATE pool_markets SET status = 'late' WHERE id = $1", [x.marketId]);
  const before = (await x.call(x.ann, 'GET', x.base)).my.cash_cents;
  await x.call(x.operator, 'POST', `${x.base}/default`, { reason: 'company stopped paying' });
  const after = (await x.call(x.ann, 'GET', x.base)).my;
  assert.deepEqual([after.cash_cents, after.holdbacks], [before, []]);
  await x.run('2026-12-12', 409);
  await x.consistent();
});

test('holdbacks are paid out on their date, and at the latest when the company has repaid in full', async (t) => {
  const x = await setup(t);
  await x.order(x.ann, 'sell', 100_000, 8_000);
  await x.run('2026-11-10');
  assert.equal((await x.call(x.ann, 'GET', x.base)).my.holdbacks[0].release_on, '2026-12-25');
  await x.order(x.ben, 'sell', 100_000, 8_000);
  await x.run('2026-12-26');
  assert.equal((await x.call(x.ann, 'GET', x.base)).my.holdbacks.length, 0);
  await x.consistent();
  await x.order(x.ben, 'sell', 100_000, 8_000, 'open-at-close');
  const { market } = await x.call(x.operator, 'POST', `${x.base}/reconcile`, { period: '2026-12', paid: true, amount_cents: 17_000_000 });
  assert.deepEqual([market.status, market.unpaid_cents, market.pool_held_cents, market.pool_cost_cents], ['closed', 0, 0, 0]);
  await x.consistent();
});

test('a monitor halts the pool, only an operator lifts it, and it cannot set a price', async (t) => {
  let answer = { halt: true, reason: 'outage reports', probabilityBps: 3_000, sell: 1, buy: 9_999 };
  const x = await setup(t, { monitor: async () => answer });
  await x.order(x.ann, 'sell', 100_000, 8_000);
  const first = await x.run();
  assert.deepEqual([first.run.reasons, first.run.buy_e4, first.run.pool_bought_cents], [['risk_halt'], 8_179, 0]);
  answer = { halt: false };
  await x.order(x.ann, 'sell', 100_000, 8_000, 'day2');
  assert.deepEqual((await x.run('2026-12-11')).run.reasons, ['risk_halt']); // a monitor cannot lift its own halt
  await x.call(x.risk, 'POST', `${x.base}/lift-halt`, {}, 403);
  await x.call(x.operator, 'POST', `${x.base}/lift-halt`, {});
  await x.order(x.ann, 'sell', 100_000, 8_000, 'day3');
  assert.equal((await x.run('2026-12-12')).run.pool_bought_cents, 100_000);
  await x.call(x.risk, 'POST', `${x.base}/halt`, { reason: 'manual check' });
  assert.deepEqual((await x.run('2026-12-13')).run.reasons, ['risk_halt']);
});

test('traders cannot operate the pool, callers without a key see nothing, and history cannot be rewritten', async (t) => {
  const x = await setup(t);
  await x.order(x.ann, 'sell', 100_000, 8_000);
  await x.run();
  for (const [path, body] of [['run', { day: '2026-12-11' }], ['revenue', { day: DAY, amount_cents: 1, source: 'x' }], ['simulated-cash', { account_id: 'ann', amount_cents: 1 }], ['halt', { reason: 'x' }], ['reconcile', { period: '2026-12', paid: true, amount_cents: 1 }]]) {
    await x.call(x.ann, 'POST', `${x.base}/${path}`, body, 403);
  }
  await x.call(null, 'GET', x.base, undefined, 401);
  const seen = JSON.stringify((await x.call(x.cat, 'GET', x.base)).my);
  assert.ok(!seen.includes('ann') && !seen.includes('100000'));
  for (const table of ['pool_ledger', 'pool_runs', 'pool_trades', 'pool_revenue_readings', 'audit_events']) {
    await assert.rejects(x.db.query(`DELETE FROM ${table}`, []), /append-only/);
  }
  await x.db.query("UPDATE engine_settings SET value = 'disabled'", []);
  await x.call(x.ann, 'GET', '/markets', undefined, 503);
  await x.order(x.ann, 'sell', 1, 8_000, 'off', 503);
});

test('days until the next reconciliation date', () => {
  assert.equal(daysToReconcile('2026-12-10', 1), 22);
  assert.equal(daysToReconcile('2026-12-01', 1), 0);
  assert.equal(daysToReconcile('2026-12-28', 5), 8);
});

test('markets are validated and created once per round', async (t) => {
  const x = await setup(t, { open: false });
  await x.call(x.operator, 'POST', '/markets', round, 409);
  await x.call(x.ann, 'POST', '/markets', { ...round, round_id: 'r2' }, 403);
  for (const wrong of [
    { investments: [] }, { investments: [...investments, investments[0]] }, { investments: [{ account_id: 'pool', paid_cents: 1 }] },
    { repayment_cap_cents: 19_999_999 }, { share_bps: 0 }, { matures_on: '2028-02-30' },
  ]) await x.call(x.operator, 'POST', '/markets', { ...round, round_id: 'r2', ...wrong }, 400);
  // 3 equal payments of a cap that does not divide evenly still sum exactly to the cap.
  const thirds = ['a', 'b', 'c'].map((account_id) => ({ account_id, paid_cents: 100 }));
  const { market } = await x.call(x.operator, 'POST', '/markets', { ...round, round_id: 'r3', repayment_cap_cents: 400, investments: thirds });
  assert.equal((await verifyMarket(x.db, market.id)).ok, true);
});

test('the engine is disabled until someone enables it', async (t) => {
  const db = await openLocalDb({ mode: 'disabled' });
  t.after(() => db.end());
  const app = createApp({ db, keys }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => app.close());
  const url = `http://127.0.0.1:${app.address().port}`;
  assert.equal((await fetch(`${url}/health`)).status, 200);
  const headers = { authorization: `Bearer ${keys.operator}`, 'x-actor-id': 'op-1', connection: 'close' };
  assert.equal((await fetch(`${url}/v1/markets`, { headers })).status, 503);
  assert.equal((await fetch(`${url}/v1/markets`, { headers: { ...headers, authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(`${url}/v1/markets`, { headers: { ...headers, 'x-actor-id': 'pool' } })).status, 400);
  assert.equal((await fetch(`${url}/v1/markets`, { method: 'POST', headers, body: '{' })).status, 400);
});

test('service keys must be long and distinct', () => {
  const env = { POOL_ENGINE_TRADER_KEY: keys.trader, POOL_ENGINE_RISK_KEY: keys.risk, POOL_ENGINE_OPERATOR_KEY: keys.operator };
  assert.deepEqual(loadKeys(env), keys);
  assert.throws(() => loadKeys({ ...env, POOL_ENGINE_RISK_KEY: 'short' }), /at least 32/);
  assert.throws(() => loadKeys({ ...env, POOL_ENGINE_RISK_KEY: keys.trader }), /different key/);
});
