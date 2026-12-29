// Applies the decisions made in core.mjs to PostgreSQL. All money is simulated.
//
// Every balance change runs in one transaction that first locks the market row, so
// two batches can never run at once and a trade is never half booked.

import { isAccountId, requirePermission } from './auth.mjs';
import {
  applyTrades, DEFAULT_RULES, decideDay, distribute, monthlyRevenue, nextTrust, POOL, splitLoss,
} from './core.mjs';
import { withTransaction } from './db.mjs';
import { ApiError, newId } from './errors.mjs';
import { askMonitor } from './risk.mjs';

const DAY_MS = 86_400_000;
const MAX_CENTS = 100_000_000_000_000;

// ---------- Helpers ----------
const bad = (message, code) => new ApiError(400, message, code);
const conflict = (message, code) => new ApiError(409, message, code);
const cents = (v, name) => {
  if (!Number.isSafeInteger(v) || v <= 0 || v > MAX_CENTS) throw bad(`${name} must be a positive whole number of USD cents.`, 'INVALID_AMOUNT');
  return v;
};
const isDay = (v) =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const calendarDay = (v, name) => {
  if (!isDay(v)) throw bad(`${name} must be a calendar date (YYYY-MM-DD).`, 'INVALID_DAY');
  return v;
};
const pastOrToday = (v, name) => {
  if (calendarDay(v, name) > new Date().toISOString().slice(0, 10)) throw bad(`${name} cannot be in the future.`, 'FUTURE_DAY');
  return v;
};
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
export const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

/** Days until the next reconciliation date; 0 on the date itself. */
export function daysToReconcile(day, reconcileDay) {
  const [y, m, d] = day.split('-').map(Number);
  const next = new Date(Date.UTC(y, d <= reconcileDay ? m - 1 : m, reconcileDay)).toISOString().slice(0, 10);
  return daysBetween(day, next);
}

const MARKET_COLUMNS = `id, round_id, name, money_mode, status, raised_cents, repayment_cap_cents, unpaid_cents, share_bps,
  matures_on::text AS matures_on, reconcile_day, reconciled_count, trust_e4, pool_size_cents, first_loss_cents,
  pool_held_cents, pool_cost_cents, last_run_day::text AS last_run_day`;

async function assertEnabled(client) {
  const { rows } = await client.query("SELECT value FROM engine_settings WHERE key = 'mode'");
  if (rows[0]?.value !== 'simulated') throw new ApiError(503, 'The pool engine is disabled.', 'ENGINE_DISABLED');
}

async function getMarket(client, marketId, { lock = false } = {}) {
  const { rows } = await client.query(`SELECT ${MARKET_COLUMNS} FROM pool_markets WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [marketId]);
  if (!rows[0]) throw new ApiError(404, 'Pool market unavailable.', 'MARKET_NOT_FOUND');
  return rows[0];
}

async function loadState(client, market) {
  const { rows } = await client.query(
    'SELECT account_key, cash_cents, face_cents FROM pool_accounts WHERE market_id = $1 ORDER BY account_key', [market.id]);
  return {
    unpaid: market.unpaid_cents,
    shareBps: market.share_bps,
    trustE4: market.trust_e4,
    poolSize: market.pool_size_cents,
    held: market.pool_held_cents,
    cost: market.pool_cost_cents,
    accounts: Object.fromEntries(rows.map((a) => [a.account_key, { cash: a.cash_cents, face: a.face_cents }])),
  };
}

async function ensureAccount(client, marketId, key) {
  await client.query('INSERT INTO pool_accounts (market_id, account_key) VALUES ($1, $2) ON CONFLICT DO NOTHING', [marketId, key]);
}

/** The only place balances change: each update also appends an immutable ledger entry. */
async function post(client, marketId, key, entryType, { cash = 0, face = 0 }, ref) {
  if (cash === 0 && face === 0) return;
  await client.query(
    `UPDATE pool_accounts SET cash_cents = cash_cents + $3, face_cents = face_cents + $4, updated_at = NOW()
      WHERE market_id = $1 AND account_key = $2`, [marketId, key, cash, face]);
  await client.query(
    `INSERT INTO pool_ledger (market_id, account_key, entry_type, cash_delta, face_delta, ref)
     VALUES ($1, $2, $3, $4, $5, $6)`, [marketId, key, entryType, cash, face, ref]);
}

const saveMarket = (client, id, state) =>
  client.query(
    `UPDATE pool_markets SET unpaid_cents = $2, trust_e4 = $3, pool_held_cents = $4, pool_cost_cents = $5, updated_at = NOW()
      WHERE id = $1`, [id, state.unpaid, state.trustE4, state.held, state.cost]);

async function audit(client, principal, marketId, action, details = {}) {
  await client.query('INSERT INTO audit_events (market_id, action, actor_role, actor_id, details) VALUES ($1, $2, $3, $4, $5::jsonb)',
    [marketId, action, principal?.role ?? 'monitor', principal?.actorId ?? null, JSON.stringify(details)]);
}

/** Shared wrapper: check permission and mode, open a transaction, lock the market. */
function onMarket(db, principal, permission, marketId, fn) {
  requirePermission(principal, permission);
  return withTransaction(db, async (client) => {
    await assertEnabled(client);
    return fn(client, await getMarket(client, marketId, { lock: true }));
  });
}

// ---------- Setup ----------

/**
 * Create a market from a funded round. `investments` lists the payments the exchange
 * has verified: [{ account_id, paid_cents }]. Each investor receives
 * repayment cap x own payment / total payments in face value.
 */
export async function createMarket(db, principal, data = {}) {
  requirePermission(principal, 'operate');
  const roundId = String(data.round_id || '').trim();
  const name = String(data.name || '').trim();
  if (!roundId || roundId.length > 128) throw bad('round_id is required.', 'INVALID_ROUND');
  if (!name || name.length > 200) throw bad('name is required.', 'INVALID_NAME');
  const cap = cents(data.repayment_cap_cents, 'repayment_cap_cents');
  const shareBps = data.share_bps;
  if (!Number.isInteger(shareBps) || shareBps < 1 || shareBps > 10_000) throw bad('share_bps must be 1 to 10000.', 'INVALID_SHARE');
  const maturesOn = calendarDay(data.matures_on, 'matures_on');
  const reconcileDay = data.reconcile_day ?? 1;
  if (!Number.isInteger(reconcileDay) || reconcileDay < 1 || reconcileDay > 28) throw bad('reconcile_day must be 1 to 28.', 'INVALID_RECONCILE_DAY');

  if (!Array.isArray(data.investments) || !data.investments.length || data.investments.length > 10_000) throw bad('investments must list 1 to 10000 verified payments.', 'INVALID_INVESTMENTS');
  const paid = data.investments.map((x) => {
    if (!isAccountId(x?.account_id)) throw bad('Each investment needs a valid account_id.', 'INVALID_ACCOUNT');
    return { key: x.account_id, paid: cents(x.paid_cents, 'paid_cents') };
  }).sort((a, b) => b.paid - a.paid || (a.key < b.key ? -1 : 1));
  if (new Set(paid.map((p) => p.key)).size !== paid.length) throw bad('List each account once.', 'DUPLICATE_ACCOUNT');
  const raised = cents(paid.reduce((n, p) => n + p.paid, 0), 'Total payments');
  if (cap < raised) throw bad('repayment_cap_cents is below the amount raised.', 'CAP_BELOW_RAISED');

  // Leftover cents go to the largest payments first, so face values always sum to the cap.
  const shares = paid.map((p) => ({ key: p.key, face: Number((BigInt(cap) * BigInt(p.paid)) / BigInt(raised)) }));
  const left = cap - shares.reduce((n, x) => n + x.face, 0);
  for (let i = 0; i < left; i += 1) shares[i].face += 1;

  return withTransaction(db, async (client) => {
    await assertEnabled(client);
    const id = newId('pool');
    const { rows } = await client.query(
      `INSERT INTO pool_markets (id, round_id, name, raised_cents, repayment_cap_cents, unpaid_cents, share_bps, matures_on, reconcile_day, created_by)
       VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $9) ON CONFLICT (round_id) DO NOTHING RETURNING id`,
      [id, roundId, name, raised, cap, shareBps, maturesOn, reconcileDay, principal.actorId]);
    if (!rows.length) throw conflict('This round already has a market.', 'MARKET_EXISTS');
    await ensureAccount(client, id, POOL);
    for (const x of shares) {
      await ensureAccount(client, id, x.key);
      await post(client, id, x.key, 'issue', { face: x.face }, `round:${roundId}`);
    }
    await audit(client, principal, id, 'market_created', { round_id: roundId, cap, raised });
    return { market: await getMarket(client, id), holders: shares.length };
  });
}

/** Open the pool with simulated capital once enough reconciliations are on record. */
export function openPool(db, principal, marketId, data = {}, rules = DEFAULT_RULES) {
  const size = cents(data.pool_size_cents, 'pool_size_cents');
  const firstLoss = cents(data.first_loss_cents, 'first_loss_cents');
  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    if (market.status !== 'pending') throw conflict('Only a pending market can be opened.', 'NOT_PENDING');
    if (market.reconciled_count < rules.minReconciliations) {
      throw conflict(`${rules.minReconciliations} on-time reconciliations are required before opening.`, 'NOT_RECONCILED');
    }
    if (firstLoss > size) throw bad('first_loss_cents exceeds the pool size.', 'INVALID_AMOUNT');
    await post(client, market.id, POOL, 'pool_funding', { cash: size }, 'open');
    await client.query(
      `UPDATE pool_markets SET status = 'open', pool_size_cents = $2, first_loss_cents = $3, updated_at = NOW() WHERE id = $1`,
      [market.id, size, firstLoss]);
    await audit(client, principal, market.id, 'pool_opened', { size, first_loss: firstLoss });
    return { market: await getMarket(client, market.id) };
  });
}

/** Credit simulated cash to an account, for testing only. */
export function depositSimulatedCash(db, principal, marketId, data = {}) {
  const amount = cents(data.amount_cents, 'amount_cents');
  const accountId = data.account_id;
  if (!isAccountId(accountId)) throw bad('A valid account_id is required.', 'INVALID_ACCOUNT');
  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    await ensureAccount(client, market.id, accountId);
    await post(client, market.id, accountId, 'simulated_deposit', { cash: amount }, newId('dep'));
    await audit(client, principal, market.id, 'simulated_deposit', { account_id: accountId, amount });
    return { ok: true };
  });
}

// ---------- Daily readings and monthly reconciliation ----------

export function recordRevenue(db, principal, marketId, data = {}) {
  const day = pastOrToday(data.day, 'day');
  const amount = data.amount_cents === 0 ? 0 : cents(data.amount_cents, 'amount_cents');
  const source = String(data.source || '').trim();
  if (!source || source.length > 300) throw bad('Name the source of this revenue figure.', 'INVALID_SOURCE');
  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    const { rows } = await client.query(
      `INSERT INTO pool_revenue_readings (market_id, day, amount_cents, source, recorded_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (market_id, day) DO NOTHING RETURNING day`, [market.id, day, amount, source, principal.actorId]);
    if (!rows.length) {
      const old = (await client.query('SELECT amount_cents FROM pool_revenue_readings WHERE market_id = $1 AND day = $2', [market.id, day])).rows[0];
      if (old.amount_cents !== amount) throw conflict('This day already has a different reading.', 'READING_EXISTS');
    }
    return { ok: true, day, idempotent: !rows.length };
  });
}

async function releaseHoldbacks(client, state, marketId, throughDay) {
  const { rows } = await client.query(
    `UPDATE pool_holdbacks SET status = 'released', updated_at = NOW()
      WHERE market_id = $1 AND status = 'held' AND ($2::date IS NULL OR release_on <= $2::date)
      RETURNING trade_id, account_key, amount_cents`, [marketId, throughDay]);
  for (const h of rows) {
    await post(client, marketId, POOL, 'holdback_release', { cash: -h.amount_cents }, h.trade_id);
    await post(client, marketId, h.account_key, 'holdback_release', { cash: h.amount_cents }, h.trade_id);
    state.accounts[POOL].cash -= h.amount_cents;
    state.accounts[h.account_key].cash += h.amount_cents;
    state.held -= h.amount_cents;
  }
}

/**
 * Monthly reconciliation. paid = true records an on-time payment, or makes up a missed
 * month; paid = false records a missed payment. All trading stops until every missed
 * month has been made up.
 */
export function recordReconciliation(db, principal, marketId, data = {}, rules = DEFAULT_RULES) {
  const { period, paid } = data;
  if (typeof period !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(period) || period > new Date().toISOString().slice(0, 7)) {
    throw bad('period must be a current or past month (YYYY-MM).', 'INVALID_PERIOD');
  }
  if (typeof paid !== 'boolean') throw bad('paid must be true or false.', 'INVALID_PAID');
  const amount = paid ? cents(data.amount_cents, 'amount_cents') : 0;

  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    if (['defaulted', 'closed'].includes(market.status)) throw conflict('This market has ended.', 'MARKET_ENDED');
    if (amount > market.unpaid_cents) throw conflict('Payment exceeds the unpaid amount.', 'OVERPAYMENT');
    const prior = (await client.query('SELECT status, amount_cents FROM pool_reconciliations WHERE market_id = $1 AND period = $2', [market.id, period])).rows[0];
    if (prior && !(prior.status === 'missed' && paid)) {
      const same = paid ? prior.status !== 'missed' && prior.amount_cents === amount : prior.status === 'missed';
      if (same) return { market, idempotent: true };
      throw conflict('This month is already reconciled.', 'PERIOD_RECONCILED');
    }

    let state = await loadState(client, market);
    if (!prior) state.trustE4 = Math.max(0, nextTrust(state.trustE4, paid, rules)); // making up a missed month changes nothing further
    await client.query(
      `INSERT INTO pool_reconciliations (market_id, period, status, amount_cents, recorded_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (market_id, period) DO UPDATE SET status = 'paid_late', amount_cents = EXCLUDED.amount_cents,
         recorded_by = EXCLUDED.recorded_by, updated_at = NOW()`,
      [market.id, period, paid ? 'paid' : 'missed', amount, principal.actorId]);

    if (paid) {
      const res = distribute(state, amount);
      state = res.state;
      for (const p of res.parts) await post(client, market.id, p.key, 'repayment', { cash: p.part, face: -p.part }, `period:${period}`);
    }
    const missed = (await client.query("SELECT 1 FROM pool_reconciliations WHERE market_id = $1 AND status = 'missed'", [market.id])).rows.length > 0;
    // A payment can be missed before opening; such a market returns to pending.
    let status = missed ? 'late' : market.pool_size_cents > 0 ? 'open' : 'pending';
    if (state.unpaid === 0) {
      status = 'closed';
      await releaseHoldbacks(client, state, market.id, null);
      await client.query("UPDATE pool_orders SET status = 'cancelled', updated_at = NOW() WHERE market_id = $1 AND status = 'open'", [market.id]);
    }
    await saveMarket(client, market.id, state);
    await client.query('UPDATE pool_markets SET status = $2, reconciled_count = reconciled_count + $3 WHERE id = $1', [market.id, status, paid && !prior ? 1 : 0]);
    await audit(client, principal, market.id, paid ? 'repayment_recorded' : 'repayment_missed', { period, amount, from: market.status, to: status });
    return { market: await getMarket(client, market.id), idempotent: false };
  });
}

/** Declare a default: trading ends and money still held back stays with the pool. */
export function declareDefault(db, principal, marketId, data = {}) {
  const reason = String(data.reason || '').trim();
  if (!reason || reason.length > 500) throw bad('Give a reason.', 'INVALID_REASON');
  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    if (market.status !== 'late') throw conflict('Only a market with a missed payment can be declared in default.', 'NOT_LATE');
    await client.query("UPDATE pool_holdbacks SET status = 'forfeited', updated_at = NOW() WHERE market_id = $1 AND status = 'held'", [market.id]);
    await client.query("UPDATE pool_orders SET status = 'cancelled', updated_at = NOW() WHERE market_id = $1 AND status = 'open'", [market.id]);
    await client.query("UPDATE pool_markets SET status = 'defaulted', pool_held_cents = 0, updated_at = NOW() WHERE id = $1", [market.id]);
    await audit(client, principal, market.id, 'default_declared', { reason });
    return { market: await getMarket(client, market.id) };
  });
}

// ---------- Halts ----------

export function raiseHalt(db, principal, marketId, data = {}) {
  const reason = String(data.reason || '').trim();
  if (!reason || reason.length > 500) throw bad('Give a reason.', 'INVALID_REASON');
  return onMarket(db, principal, 'halt', marketId, async (client, market) => {
    await client.query(
      `INSERT INTO pool_halts (id, market_id, source, reason, raised_by) VALUES ($1, $2, 'operator', $3, $4)
       ON CONFLICT (market_id) WHERE lifted_at IS NULL DO NOTHING`, [newId('halt'), market.id, reason, principal.actorId]);
    await audit(client, principal, market.id, 'pool_halted', { reason });
    return { halted: true };
  });
}

export function liftHalt(db, principal, marketId) {
  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    const { rows } = await client.query(
      'UPDATE pool_halts SET lifted_by = $2, lifted_at = NOW() WHERE market_id = $1 AND lifted_at IS NULL RETURNING id', [market.id, principal.actorId]);
    if (rows.length) await audit(client, principal, market.id, 'halt_lifted');
    return { halted: false };
  });
}

// ---------- Orders ----------

const orderView = `id, market_id, side, face_cents, limit_e4, filled_face_cents, status, run_day::text AS run_day, created_at`;

export function placeOrder(db, principal, marketId, data = {}) {
  const face = cents(data.face_cents, 'face_cents');
  const { side, limit_e4: limit } = data;
  const clientKey = String(data.client_key || '').trim();
  if (!['buy', 'sell'].includes(side)) throw bad('side must be buy or sell.', 'INVALID_SIDE');
  if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw bad('limit_e4 must be 1 to 10000 (0.0001 to 1.0000).', 'INVALID_LIMIT');
  if (!clientKey || clientKey.length > 128) throw bad('client_key is required.', 'INVALID_CLIENT_KEY');

  return onMarket(db, principal, 'trade', marketId, async (client, market) => {
    const replay = (await client.query(
      `SELECT ${orderView} FROM pool_orders WHERE market_id = $1 AND account_id = $2 AND client_key = $3`, [market.id, principal.actorId, clientKey])).rows[0];
    if (replay) {
      if (replay.side !== side || replay.face_cents !== face || replay.limit_e4 !== limit) throw conflict('client_key was used for a different order.', 'CLIENT_KEY_REUSED');
      return { order: replay, idempotent: true };
    }
    if (market.status !== 'open') throw conflict('This market is not accepting orders.', 'MARKET_NOT_OPEN');

    const acct = (await client.query('SELECT cash_cents, face_cents FROM pool_accounts WHERE market_id = $1 AND account_key = $2', [market.id, principal.actorId])).rows[0]
      ?? { cash_cents: 0, face_cents: 0 };
    const { rows: open } = await client.query("SELECT side, face_cents, limit_e4 FROM pool_orders WHERE market_id = $1 AND account_id = $2 AND status = 'open'", [market.id, principal.actorId]);
    if (open.some((o) => o.side !== side)) throw conflict('Cancel your open orders on the other side first.', 'OPPOSITE_ORDER_OPEN');
    const cost = (o) => (BigInt(o.face_cents) * BigInt(side === 'sell' ? 10_000 : o.limit_e4) + 9_999n) / 10_000n;
    const needed = [...open, { face_cents: face, limit_e4: limit }].reduce((n, o) => n + cost(o), 0n);
    if (needed > BigInt(side === 'sell' ? acct.face_cents : acct.cash_cents)) {
      throw conflict(side === 'sell' ? 'You do not hold enough units.' : 'Not enough simulated cash.', 'INSUFFICIENT_BALANCE');
    }
    const { rows } = await client.query(
      `INSERT INTO pool_orders (id, market_id, account_id, client_key, side, face_cents, limit_e4)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${orderView}`, [newId('ord'), market.id, principal.actorId, clientKey, side, face, limit]);
    return { order: rows[0], idempotent: false };
  });
}

export async function cancelOrder(db, principal, orderId) {
  requirePermission(principal, 'trade');
  const own = (await db.query('SELECT market_id FROM pool_orders WHERE id = $1 AND account_id = $2', [orderId, principal.actorId])).rows[0];
  if (!own) throw new ApiError(404, 'Order unavailable.', 'ORDER_NOT_FOUND');
  // Lock the market first so a cancellation cannot race the daily batch.
  return onMarket(db, principal, 'trade', own.market_id, async (client) => {
    const { rows } = await client.query(
      `UPDATE pool_orders SET status = 'cancelled', updated_at = NOW() WHERE id = $1 AND status IN ('open', 'cancelled') RETURNING ${orderView}`, [orderId]);
    if (!rows[0]) throw conflict('This order already went through a batch.', 'ORDER_CLOSED');
    return { order: rows[0] };
  });
}

// ---------- Daily batch ----------

async function revenueWindow(client, marketId, day, length) {
  const { rows } = await client.query(
    `SELECT r.amount_cents FROM generate_series($2::date - ($3::int - 1), $2::date, interval '1 day') AS d(day)
       LEFT JOIN pool_revenue_readings r ON r.market_id = $1 AND r.day = d.day::date ORDER BY d.day`, [marketId, day, length]);
  return rows.map((r) => r.amount_cents);
}

const RUN_COLUMNS = `day::text AS day, trust_e4, unpaid_cents, month_revenue_cents, months_to_repay::float8 AS months_to_repay, sell_e4, buy_e4, match_e4,
  reasons, offered_cents, matched_cents, pool_bought_cents, pool_sold_cents, pool_nav_cents`;

async function readRun(client, marketId, day) {
  const run = (await client.query(`SELECT ${RUN_COLUMNS} FROM pool_runs WHERE market_id = $1 AND day = $2`, [marketId, day])).rows[0];
  if (!run) return null;
  const { rows: trades } = await client.query(
    'SELECT seller_key, buyer_key, face_cents, price_e4, cash_cents, holdback_cents FROM pool_trades WHERE market_id = $1 AND day = $2 ORDER BY created_at, id', [marketId, day]);
  return { run, trades };
}

/**
 * Run the batch for one day. Repeating a day returns the first result.
 * The monitor can only halt the pool; see risk.mjs.
 */
export async function runDay(db, principal, marketId, { day, monitor = null, rules = DEFAULT_RULES } = {}) {
  requirePermission(principal, 'operate');
  pastOrToday(day, 'day');
  await assertEnabled(db);
  const before = await getMarket(db, marketId);
  const done = await readRun(db, marketId, day);
  if (done) return { ...done, idempotent: true };

  // A monitor may take many seconds, so ask before taking any lock.
  const verdict = await askMonitor(before.status === 'open' ? monitor : null, {
    marketId, day,
    dailyRevenue: await revenueWindow(db, marketId, day, rules.revenueWindowDays),
    unpaidCents: before.unpaid_cents, shareBps: before.share_bps, trustE4: before.trust_e4, maturesOn: before.matures_on,
  });

  return onMarket(db, principal, 'operate', marketId, async (client, market) => {
    const raced = await readRun(client, marketId, day);
    if (raced) return { ...raced, idempotent: true };
    if (!['open', 'late'].includes(market.status)) throw conflict('This market is not trading.', 'MARKET_NOT_OPEN');
    if (market.last_run_day && day < market.last_run_day) throw conflict('A later day has already run.', 'DAY_OUT_OF_ORDER');

    if (verdict.halt) {
      const { rows } = await client.query(
        `INSERT INTO pool_halts (id, market_id, source, reason, probability_bps) VALUES ($1, $2, 'monitor', $3, $4)
         ON CONFLICT (market_id) WHERE lifted_at IS NULL DO NOTHING RETURNING id`, [newId('halt'), marketId, verdict.reason, verdict.probabilityBps]);
      if (rows.length) await audit(client, null, marketId, 'pool_halted', { reason: verdict.reason });
    }
    const halted = (await client.query('SELECT 1 FROM pool_halts WHERE market_id = $1 AND lifted_at IS NULL', [marketId])).rows.length > 0;
    const late = market.status === 'late';

    let state = await loadState(client, market);
    if (!late) await releaseHoldbacks(client, state, marketId, day);
    const revenue = monthlyRevenue(await revenueWindow(client, marketId, day, rules.revenueWindowDays), rules);
    const { rows: orders } = await client.query("SELECT id, account_id, side, face_cents, limit_e4 FROM pool_orders WHERE market_id = $1 AND status = 'open' ORDER BY seq", [marketId]);

    const result = decideDay(state, orders.map((o) => ({ id: o.id, who: o.account_id, side: o.side, face: o.face_cents, limit: o.limit_e4 })), {
      monthRevenue: revenue,
      daysToMaturity: daysBetween(day, market.matures_on),
      daysToReconcile: daysToReconcile(day, market.reconcile_day),
      haltPool: halted,
      late,
    }, rules);
    state = applyTrades(state, result.trades);

    await client.query(
      `INSERT INTO pool_runs (market_id, day, trust_e4, unpaid_cents, month_revenue_cents, months_to_repay, sell_e4, buy_e4, match_e4,
         reasons, offered_cents, matched_cents, pool_bought_cents, pool_sold_cents, pool_nav_cents, rules_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16::jsonb)`,
      [marketId, day, state.trustE4, state.unpaid, revenue == null ? null : Math.round(revenue),
        // Cap the stored value: near-zero revenue makes it meaninglessly large.
        result.months == null ? null : Math.min(result.months, 99_999_999).toFixed(4),
        result.sell, result.buy, result.matchPrice, JSON.stringify(result.reasons), result.offered, result.matched,
        result.poolBought, result.poolSold, result.nav, JSON.stringify(rules)]);

    const filled = new Map();
    for (const t of result.trades) {
      const tradeId = newId('ptr');
      await client.query(
        `INSERT INTO pool_trades (id, market_id, day, seller_key, buyer_key, sell_order_id, buy_order_id, face_cents, price_e4, cash_cents, holdback_cents)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [tradeId, marketId, day, t.seller, t.buyer, t.sellOrder, t.buyOrder, t.face, t.price, t.cash, t.holdback]);
      await post(client, marketId, t.seller, 'trade', { cash: t.cash - t.holdback, face: -t.face }, tradeId);
      await post(client, marketId, t.buyer, 'trade', { cash: t.holdback - t.cash, face: t.face }, tradeId);
      if (t.holdback > 0) {
        await client.query('INSERT INTO pool_holdbacks (trade_id, market_id, account_key, amount_cents, release_on) VALUES ($1,$2,$3,$4,$5)',
          [tradeId, marketId, t.seller, t.holdback, addDays(day, rules.holdbackDays)]);
      }
      for (const id of [t.sellOrder, t.buyOrder]) if (id) filled.set(id, (filled.get(id) ?? 0) + t.face);
    }
    for (const o of orders) {
      const n = filled.get(o.id) ?? 0;
      await client.query('UPDATE pool_orders SET status = $2, filled_face_cents = $3, run_day = $4, updated_at = NOW() WHERE id = $1',
        [o.id, n === 0 ? 'unfilled' : n === o.face_cents ? 'filled' : 'partial', n, day]);
    }
    await saveMarket(client, marketId, state);
    await client.query('UPDATE pool_markets SET last_run_day = $2 WHERE id = $1', [marketId, day]);
    await audit(client, principal, marketId, 'day_run', { day, trades: result.trades.length, reasons: result.reasons });
    return { ...(await readRun(client, marketId, day)), idempotent: false };
  });
}

// ---------- Queries ----------

export async function listMarkets(db, principal) {
  requirePermission(principal, 'read');
  await assertEnabled(db);
  const { rows } = await db.query(
    `SELECT m.id, m.round_id, m.name, m.status, m.money_mode, m.unpaid_cents, m.repayment_cap_cents, m.matures_on::text AS matures_on,
            l.day::text AS priced_on, l.sell_e4, l.buy_e4
       FROM pool_markets m
       LEFT JOIN LATERAL (SELECT day, sell_e4, buy_e4 FROM pool_runs WHERE market_id = m.id ORDER BY day DESC LIMIT 1) l ON TRUE
      ORDER BY m.created_at DESC`);
  return { markets: rows };
}

/** Market data plus the calling account's own position and orders, never anyone else's. */
export async function getMarketView(db, principal, marketId) {
  requirePermission(principal, 'read');
  await assertEnabled(db);
  const m = await getMarket(db, marketId);
  const [runs, halt, mine, held, orders, poolAcct] = await Promise.all([
    db.query(`SELECT ${RUN_COLUMNS} FROM pool_runs WHERE market_id = $1 ORDER BY day DESC LIMIT 60`, [m.id]),
    db.query('SELECT source, raised_at FROM pool_halts WHERE market_id = $1 AND lifted_at IS NULL', [m.id]),
    db.query('SELECT cash_cents, face_cents FROM pool_accounts WHERE market_id = $1 AND account_key = $2', [m.id, principal.actorId]),
    db.query("SELECT amount_cents, release_on::text AS release_on FROM pool_holdbacks WHERE market_id = $1 AND account_key = $2 AND status = 'held' ORDER BY release_on", [m.id, principal.actorId]),
    db.query(`SELECT ${orderView} FROM pool_orders WHERE market_id = $1 AND account_id = $2 ORDER BY seq DESC LIMIT 50`, [m.id, principal.actorId]),
    db.query('SELECT cash_cents, face_cents FROM pool_accounts WHERE market_id = $1 AND account_key = $2', [m.id, POOL]),
  ]);
  const last = runs.rows[0];
  return {
    market: m,
    halt: halt.rows[0] ?? null,
    pool: {
      ...poolAcct.rows[0],
      last_nav_cents: last?.pool_nav_cents ?? null,
      loss_split: last?.pool_nav_cents == null ? null : splitLoss(last.pool_nav_cents, m.pool_size_cents, m.first_loss_cents),
    },
    runs: runs.rows,
    my: { ...(mine.rows[0] ?? { cash_cents: 0, face_cents: 0 }), holdbacks: held.rows, orders: orders.rows },
  };
}

/** Self-check: balances equal the ledger, face values sum to the unpaid amount, holdbacks match. */
export async function verifyMarket(client, marketId) {
  const m = await getMarket(client, marketId);
  const q = async (sql) => Number((await client.query(sql, [marketId])).rows[0].n);
  const drift = await q(
    `SELECT COUNT(*) AS n FROM pool_accounts a
       LEFT JOIN (SELECT account_key, SUM(cash_delta) AS c, SUM(face_delta) AS f FROM pool_ledger WHERE market_id = $1 GROUP BY account_key) l USING (account_key)
      WHERE a.market_id = $1 AND (a.cash_cents <> COALESCE(l.c, 0) OR a.face_cents <> COALESCE(l.f, 0))`);
  const face = await q('SELECT COALESCE(SUM(face_cents), 0) AS n FROM pool_accounts WHERE market_id = $1');
  const held = await q("SELECT COALESCE(SUM(amount_cents), 0) AS n FROM pool_holdbacks WHERE market_id = $1 AND status = 'held'");
  const problems = [];
  if (drift) problems.push(`${drift} account(s) differ from the ledger`);
  if (face !== m.unpaid_cents) problems.push(`units ${face} differ from unpaid ${m.unpaid_cents}`);
  if (held !== m.pool_held_cents) problems.push(`holdbacks ${held} differ from ${m.pool_held_cents}`);
  return { ok: problems.length === 0, problems };
}


