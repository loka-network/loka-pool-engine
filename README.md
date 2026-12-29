# Loka Pool Engine

Daily pricing, matching and liquidity pool engine for the Loka Cash Flow Exchange.

Investors fund a company in return for a fixed total repayment, paid monthly from its revenue. This service lets them sell their remaining claim before the company has repaid. Once a day it computes a price from the company's revenue, matches buyers and sellers, and lets a liquidity pool take what is left, within limits.

> **Simulated funds only.** The engine is not connected to any bank, payment provider or blockchain, and it is disabled until someone enables simulation mode.

## Quick start

Requires Node.js 20.6 or later. The demo and tests use an in-memory database, so nothing else is needed.

```bash
npm install
npm run demo
npm test
```

To run the service, create a PostgreSQL database, copy `.env.example` to `.env` and fill it in. Then:

```bash
node --env-file=.env scripts/migrate.mjs
node --env-file=.env scripts/set-mode.mjs simulated
node --env-file=.env src/server.mjs
```

## How a day works

1. Ask the risk monitor whether to halt. An error or timeout counts as a halt.
2. Release holdbacks that are due.
3. Compute the price from the last 30 days of revenue.
4. Check stop conditions and limits.
5. Match participants at one uniform price, then let the pool take the remainder.
6. Record balances, units, trades and holdbacks in one transaction. Unfilled orders expire.

Running the same day again returns the first result.

### Pricing

```
t    = unpaid amount / (30-day revenue x revenue share)
ask  = q ^ t
bid  = min(ask ^ 2, 0.90)
```

`q` starts at 0.99. It rises slightly with each on-time payment, up to 0.99, and falls after a missed one. With $170,000 unpaid and $170,000 in monthly revenue at a 10% share, `t` is 10, the ask is 0.9044 and the bid is 0.8179.

### Default limits

| Rule | Default |
|---|---|
| Daily pool purchases | 1% of the unpaid amount |
| Pool inventory | 25% of the pool, and 25% of the unpaid amount |
| Minimum cash | 10% of the pool |
| Holdback on pool purchases | 15% for 45 days |
| Before a reconciliation date | sell only for 5 days |
| Loss stop | 12% |
| Before opening | 3 on-time reconciliations |

The pool also stops when today's revenue is missing, when the company cannot repay before maturity, or during a risk halt. A missed company payment stops all trading.

## API

Every request except `GET /health` needs `Authorization: Bearer <role key>` and `X-Actor-Id: <account or operator id>`. The exchange signs in its own users and must set `X-Actor-Id` itself, never from client input. Keep this service on a private network.

| Endpoint | Role |
|---|---|
| `GET /v1/markets`, `GET /v1/markets/:id` | any |
| `POST /v1/markets/:id/orders`, `POST /v1/orders/:id/cancel` | trader |
| `POST /v1/markets/:id/halt` | risk, operator |
| `POST /v1/markets` | operator |
| `POST /v1/markets/:id/{open,simulated-cash,revenue,reconcile,run,lift-halt,default}` | operator |

Amounts are integer USD cents. `face_cents: 100` is one unit, and `limit_e4: 8000` is a price of 0.8000.

```json
{ "side": "sell", "face_cents": 300000, "limit_e4": 7500, "client_key": "order-123" }
```

## Code layout

| Path | Purpose |
|---|---|
| `src/core.mjs` | Pricing, matching and limits. Pure computation |
| `src/risk.mjs` | Risk monitor interface. A monitor can halt the pool but cannot change a price |
| `src/service.mjs` | Markets, orders, daily batch and reconciliation |
| `src/server.mjs`, `src/auth.mjs` | HTTP API and role keys |
| `migrations/` | Database schema |
| `scripts/` | Demo, migrations and mode switch |

## Not implemented yet

- Automatic revenue collection and daily scheduling
- A model-based risk monitor; the server uses a simple revenue-drop rule
- Pool liquidation and profit distribution
- Real payments
