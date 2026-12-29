import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { authenticate, loadKeys } from './auth.mjs';
import { openDatabase } from './db.mjs';
import { ApiError } from './errors.mjs';
import { revenueDropMonitor } from './risk.mjs';
import * as engine from './service.mjs';

const MAX_BODY_BYTES = 1_000_000;
const MARKET_ACTIONS = {
  open: engine.openPool,
  'simulated-cash': engine.depositSimulatedCash,
  revenue: engine.recordRevenue,
  reconcile: engine.recordReconciliation,
  default: engine.declareDefault,
  halt: engine.raiseHalt,
  'lift-halt': engine.liftHalt,
  orders: engine.placeOrder,
};

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ApiError(413, 'Request body is too large.', 'BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* reported below */ }
  throw new ApiError(400, 'The request body must be a JSON object.', 'INVALID_JSON');
}

async function route(db, principal, method, path, body, monitor) {
  if (path === '/v1/markets') {
    if (method === 'GET') return engine.listMarkets(db, principal);
    if (method === 'POST') return engine.createMarket(db, principal, body);
  }
  const cancel = path.match(/^\/v1\/orders\/([\w-]+)\/cancel$/);
  if (cancel && method === 'POST') return engine.cancelOrder(db, principal, cancel[1]);

  const [, marketId, action] = path.match(/^\/v1\/markets\/([\w-]+)(?:\/([a-z-]+))?$/) ?? [];
  if (marketId && !action && method === 'GET') return engine.getMarketView(db, principal, marketId);
  if (marketId && action && method === 'POST') {
    // Only the day comes from the request; the monitor and the limits are server-side.
    if (action === 'run') return engine.runDay(db, principal, marketId, { day: body.day, monitor });
    if (Object.hasOwn(MARKET_ACTIONS, action)) return MARKET_ACTIONS[action](db, principal, marketId, body);
  }
  throw new ApiError(404, 'Not found.', 'NOT_FOUND');
}

export function createApp({ db, keys, monitor = null, log = console.error }) {
  return createServer(async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    try {
      const { pathname } = new URL(req.url, 'http://localhost');
      if (pathname === '/health' && req.method === 'GET') {
        await db.query('SELECT 1', []);
        return send(200, { ok: true });
      }
      const principal = authenticate(req.headers, keys);
      const body = req.method === 'POST' ? await readJson(req) : {};
      return send(200, await route(db, principal, req.method, pathname, body, monitor));
    } catch (err) {
      if (err instanceof ApiError) return send(err.status, { error: err.message, code: err.code });
      log(err);
      return send(503, { error: 'Service unavailable.', code: 'UNAVAILABLE' });
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const db = openDatabase(process.env.DATABASE_URL);
  const app = createApp({ db, keys: loadKeys(), monitor: revenueDropMonitor });
  const port = Number(process.env.PORT || 8080);
  app.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`loka-pool-engine listening on port ${port}`));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close(() => db.end()));
}
