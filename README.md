# Tomato Live — order dispatch & live tracking platform

A multi-city backend **and** frontend for Tomato's delivery marketplace: idempotent ordering, a payment-gated order state machine, geo-indexed rider location pings, queue-driven nearest-rider dispatch with 30-second offers and capacity limits, surge-aware payout priority, 2-order route batching, per-actor/IP rate limiting, realtime customer tracking with live ETAs, signed payment webhooks, grounded AI support, ops delay classification — plus a Preact console, customer tracking page, rider app and scenario lab served from the same Worker. Each city runs in its own Durable Object shard selected at the edge.

- **Live app:** <https://tomato-live.suryansh8x.workers.dev>
- **Dispatch console:** <https://tomato-live.suryansh8x.workers.dev/> · **Customer tracking:** [/track](https://tomato-live.suryansh8x.workers.dev/track) · **Rider app:** [/rider](https://tomato-live.suryansh8x.workers.dev/rider) · **Scenario lab:** [/lab](https://tomato-live.suryansh8x.workers.dev/lab)
- **Interactive docs:** <https://tomato-live.suryansh8x.workers.dev/docs>
- **OpenAPI 3 JSON:** <https://tomato-live.suryansh8x.workers.dev/openapi.json>
- **Second deployment (same code, org account):** <https://tomato-live.ag-precisionforge3dprototyping.workers.dev> — shares the org account's Workers Free Durable Objects daily quota; if that allowance is exhausted it resumes at 00:00 UTC.
- **GitHub:** <https://github.com/suryansh8x/tomato-live>


> The primary live URL runs on a dedicated Workers Free account so its Durable Objects quota is not shared with other apps. If a deployment ever shows the “temporarily unavailable” / quota notice, that account has used up its daily Durable Objects row allowance (5M rows read / 100k rows written per account): it resets at 00:00 UTC with no redeploy needed, and `npm run dev` always runs the whole app locally.

Deployment flags on the live URL: `ENABLE_EVAL=true`, `OFFER_TIMEOUT_SECONDS=30`, `RIDER_OFFLINE_SECONDS=60`, `ENABLE_SURGE=true`, `SURGE_MAX_MULTIPLIER=3`, `RATE_LIMIT_ENABLED=true`, `DISPATCH_DEBOUNCE_MS=250`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ADMIN_EMAIL=admin@tomato.local`, `ADMIN_PASSWORD=tomato-admin-demo`.

---

## Architecture

One Cloudflare Worker deployment contains a thin HTTP edge plus **one independent city coordinator Durable Object per city** (`TomatoCore`), each with its own embedded SQLite database, durable job queue, alarm-driven dispatch worker, surge calculator, rate-limit counters and SSE/WebSocket hub. The edge resolves the city (`X-City-Id` header, `?city=` query, or the `CITY_ID` default) and routes directly to `env.CORE.idFromName(city)`.

```
Browser ── Preact SPA (console · /track · /rider · /lab) served by the same Worker
Client / rider app / restaurant / payment provider
                    │  HTTPS + JWT, SSE or WebSocket
                    │  X-City-Id: blr  (or ?city=blr; default CITY_ID)
                    ▼
   Worker edge (src/index.ts) ── SPA + /assets/*, /docs, /openapi.json, /health, CORS
        │  resolveCity + rate-limit/actor context survive the hop
        ├──────────────────────────┬──────────────────────────┐
        ▼                          ▼                          ▼
  DO "blr" (TomatoCore)      DO "del" (TomatoCore)      DO "mum" (TomatoCore)
  SQLite: orders, offers,    SQLite: …                  SQLite: …
  jobs, riders+locations,    Same code + migrations     Same code + migrations
  rate_limits, idempotency,  Isolated data, queue,      Isolated data, queue,
  payments, surge, SSE hub   alarms and rate buckets    alarms and rate buckets
```

Why this shape:

- **Atomic invariants without distributed locks.** A Durable Object handles one event at a time and `transactionSync` wraps every state change. Dispatch, offer acceptance, capacity accounting, and idempotency are decided inside one SQLite transaction. Conditional `UPDATE … RETURNING` statements are the final guard.
- **Dispatch is never inside an HTTP request.** `POST /api/orders/:id/status` with `READY` only inserts a job into `jobs` and sets an alarm. The alarm handler (`runAlarm` → `dispatchOrder`) chooses riders, writes offers, expires offers, and re-offers. `POST …/accept` only flips an already-created offer to accepted.
- **Multi-city by construction, one deployable.** Every city is a separate Durable Object with isolated orders, riders, offers, jobs, rate-limit counters and tracking sockets. Adding a city needs no schema or code change — send `X-City-Id: <city>` (or `?city=`); `/api/cities/:city/summary` routes straight to that shard. See [Location write scaling](#how-do-location-writes-scale) for sharding further *within* a very large city.
- **One deployable, no external services.** SQLite in the DO replaces a separate Redis/Postgres pair for city scale; the location store uses an indexed geohash-5 cell column, the durable lease-free queue is the `jobs` table, and rate limits use the same transactional store. No cross-city lock or shared queue exists. The frontend is built into two assets and embedded in the Worker bundle at build time, so there is no separate static host, CDN config or runtime dependency.

Source layout:

| Path | Role |
| --- | --- |
| `src/index.ts` | Worker edge: SPA routes (`/`, `/ops`, `/track`, `/rider`, `/lab`), `/assets/app.js` + `/assets/app.css` with ETags, city resolution/shard routing (`X-City-Id`/`?city=`), `/api/cities/:city/summary`, `/api-info`, `/docs`, `/openapi.json`, `/health`, CORS, proxy to the selected city DO |
| `src/core.ts` | Per-city Durable Object: schema + additive column migrations, SQL helpers, SSE/WebSocket stream opening, alarm hook |
| `src/app.ts` | Router + all HTTP handlers, rate-limit enforcement/headers, auth/JWT checks, validation, error envelope |
| `src/modules/orders.ts` | Order creation/idempotency, surge snapshots, ETA, serialization, state transitions |
| `src/modules/dispatch.ts` | Durable queue worker, offers, expiry, route batching, surge-adjusted payout locked on offers |
| `src/modules/candidates.ts` | Geohash-indexed online-rider candidate query and shared capacity accounting |
| `src/modules/surge.ts` | Deterministic surge multiplier, fee/payout quote, queue-priority calculation |
| `src/modules/ratelimit.ts` | Route-aware fixed-window buckets and atomic SQLite UPSERT counters |
| `src/modules/queue.ts` | Durable job queue, READY coalescing window, priority-aware waiting-order enqueue |
| `src/modules/riders.ts` | Location ingestion, ETA fan-out, offers list, atomic accept, batch accept |
| `src/modules/payments.ts` | Signed webhook verification, idempotent processing, payment gate |
| `src/modules/support.ts` | Grounded tool-calling support agent |
| `src/modules/ops.ts` | Ops delay classification endpoints |
| `src/domain/state.ts`, `delay.ts` | Pure state machine rules and evidence-based delay classifier |
| `src/lib/*` | JWT, HMAC/webhook signatures, geohash + haversine + ETA, city id validation, validation helpers, errors |
| `src/openapi.ts`, `src/docs.ts` | OpenAPI document and Swagger UI page |
| `tests/unit/*` | 33 Vitest unit tests (geo/geohash/ETA, state machine, delay classifier, JWT, webhook signatures, surge/payout priority, city ids, rate-limit rules) |
| `tests/integration.mjs` | 14 end-to-end scenarios (races, expiry, capacity, offline, SSE/WS, webhook, support, route batching, surge-aware priority, multi-city isolation, rate-limit 429) |
| `scripts/simulate.mjs` | 100-rider / 200-order (configurable 300) moving-rider simulator |
| `web/src/*` | Preact + TypeScript frontend (`app.tsx`, `views/*`, `components/*`, `demo.ts` scenario engine, `api.ts` client + SSE reader, `mapdata.ts` procedural map, `store.ts`, hand-written CSS in `css/*`) |
| `scripts/build-web.mjs` | esbuild frontend build → `dist/web/app.{js,css}` → `src/generated/web-assets.ts` |
| `scripts/ui-smoke.mjs` | Headless Chromium UI smoke test (`npm run test:ui`) against an isolated `ui-smoke` shard |

---

## Walkthrough answers

### How do you prevent double assignment?

Four independent layers:

1. **One coordinator, serialized decisions.** All order/offer state lives in one Durable Object; every mutation runs inside `ctx.storage.transactionSync`. Concurrent accepts cannot interleave their read-modify-write.
2. **Only the alarm worker creates offers**, and it first checks for any still-pending offer for the order. A rider sees at most one live offer per order; `UNIQUE(order_id, rider_id)` on `offers` also prevents re-offering the same order to the same rider.
3. **Accept is a conditional transaction, not a read-then-write:**
   ```sql
   UPDATE offers SET status='ACCEPTED', responded_at=?
    WHERE id=? AND status='PENDING' AND expires_at > ? RETURNING id;

   UPDATE orders SET rider_id=?, assigned_at=?, ...
    WHERE id=? AND status='READY' AND rider_id IS NULL RETURNING id;
   ```
   If either `RETURNING` is empty the transaction throws and rolls back. A second accept (same rider or anyone else) sees `status != 'PENDING'` and gets `409 OFFER_ALREADY_ACCEPTED`/`OFFER_EXPIRED`; if the order was already claimed it gets `409 ORDER_ALREADY_ASSIGNED`.
4. **Capacity is part of both sides.** Candidate selection only offers to riders with `capacity - active(READY|PICKED_UP) - pending_offers > 0`; accept re-counts active orders inside its transaction and returns `409 RIDER_AT_CAPACITY` if full. Batches are only created when the rider has two free slots and batch accept checks `active + pending_batch <= capacity`.

The integration test fires concurrent duplicate accepts and a 12-order/5-rider race; the simulator drives 100 riders / 300 orders and asserts zero double assignments and zero capacity violations.

### What happens when a rider accepts after the timeout?

Every offer has `expires_at = created_at + 30s` and the DO alarm is scheduled for the earliest offer expiry.

- If the alarm has already run, the offer is `EXPIRED` → `409 OFFER_EXPIRED`.
- If the rider's HTTP request arrives just after `expires_at` but before the alarm ran, the accept handler checks `expires_at <= now`, marks the offer `EXPIRED` in a small committed transaction, enqueues the next dispatch, wakes the alarm, and returns `409 OFFER_EXPIRED` with `{ offer_id, order_id }`.
- The order is **not** assigned to that rider. The expiry enqueues `DISPATCH_ORDER`; the alarm worker re-runs candidate selection excluding every rider who already had an offer for that order, so the next nearest eligible rider gets a fresh 30-second offer. The late accept can never steal the active offer from that next rider.

The same path covers a rider who simply never responds (alarm expires the offer and re-dispatches) and an explicit `POST /api/riders/:id/offers/:offerId/decline`.

### How do location writes scale?

Current implementation (one isolated Durable Object per city, zero external infrastructure):

- Each ping is a **single-row upsert** into `rider_locations(rider_id PK, lat, lng, geo_cell, last_seen)`. There is no per-ping history table, so write amplification is one row per 5 seconds per rider — 20 writes/sec for 100 riders, trivial for SQLite-in-a-DO.
- `geo_cell` is a precision-5 geohash (~4.9 km × 4.9 km cell at Bengaluru) with an index. Nearest-rider lookup computes the cell range covering the 10 km dispatch radius, queries `WHERE geo_cell IN (≤36 cells) AND last_seen >= cutoff`, then applies exact haversine distance and capacity/candidate filters. It never scans all riders or all historical pings.
- A ping only fans out ETA recalculation to that rider's active orders (usually 0–2 rows) and pushes SSE/WebSocket `location` events directly from the DO; it does not rebuild order timelines.
- Online state is derived, not written: online iff `now - last_seen <= 60s`. Dispatch filters on `last_seen >= now - 60s`. A ping from an offline rider (or a rider freeing capacity via delivery) enqueues waiting `READY` orders.

**Multi-city scaling is implemented, not just documented.** The Worker edge resolves a city from `X-City-Id` / `?city=` (default `CITY_ID`) and routes to `env.CORE.idFromName(city)`, so every city gets its own SQLite store, queue, alarm worker, tracking hub and rate-limit table. City A's traffic, queue depth, surge and rate limits cannot affect City B; a city is added by sending its first request (no schema or deploy change). `GET /api/cities/:city/summary` addresses one shard directly for ops dashboards, and responses echo `X-City-Id`.

**Scaling within a single very large city** (for example the 50k-orders/day target in one metropolis) is the next horizon: shard location rows by geohash-5 cell, use Redis `GEOADD`/`GEOSEARCH` (or PostGIS `GEOGRAPHY(Point)` + GiST) with `last_seen` TTLs for ping writes, and let dispatch shards consume `READY`/expiry events from a queue (SQS/Kafka/Redis Streams). Offers are claimed with a Lua script or `UPDATE … WHERE status='PENDING'` against a partitioned order store; tracking events fan out through Redis Pub/Sub. The surge, payout-priority, batching, capacity and API contracts remain unchanged — only the intra-city location/dispatch transport is swapped.

---

## Frontend

The frontend is a **Preact 11 + TypeScript** single-page app bundled with esbuild (no React, no UI kit, no runtime dependencies). Its output is one JS file (~210 KiB) and one CSS file (~224 KiB including three bundled woff2 fonts as data URIs), embedded into the Worker as string constants by `scripts/build-web.mjs`. The Worker serves `/assets/app.js` and `/assets/app.css` with ETags and ten-minute caching, and returns the SPA shell for `/`, `/ops`, `/track`, `/rider` and `/lab`. Fonts, maps, icons and illustrations are all local — the page makes zero third-party network requests.

### Surfaces

| Route | Surface | What you can do |
| --- | --- | --- |
| `/` (or `/ops`) | **Dispatch console** | KPI strip with live sparklines; pan/zoom SVG city map with clustered kitchen markers, drop-off pins, rider markers, route lines and hover tooltips; dark **Surge index** card with threshold gauge and a live quote calculator (`GET /api/surge?total=`); dispatch pipeline; delay/risk monitor (`GET /api/ops/delays`); filterable, searchable orders table; order drawer with lifecycle stepper, fitted route map, admin state actions through the real state machine, items/payout breakdown, timeline, grounded AI chat and a live SSE event log. |
| `/track` | **Customer tracking** | Look up an order with its ID + access token (or one click **Start a live demo order**); hero with editorial status headline, live ETA, lifecycle stepper and progress bar; animated map following the rider; rider card; timestamped activity timeline plus pushed event lines; items and surge breakdown; **Ask Tomato AI** grounded support chat. Shareable links use `?order=…&token=…`, which the app consumes, stores in the local session and strips from the address bar. |
| `/rider` | **Rider app** | Create a demo rider (capacity 1–3) or resume a saved one from the actor forge; online/offline switch with 8 s location heartbeats; 1.2 s offer polling; offer cards with 30-second countdown rings, surge bonus, batch grouping and per-stop payouts; accept/decline with atomic batch accept; active delivery cards with pickup/drop-off actions and live distances; rider map; **auto-pilot** toggles (auto-accept, auto-ride, auto-demand) that run a full shift unattended; session earnings/delivery stats. |
| `/lab` | **Scenario lab** | Three scripted scenarios with a dark live console (step checklist, timestamped log, elapsed time, run-again/cancel and deep links); **Actor forge** (`POST /api/eval/actors` with copyable JWTs and "Ride as"); **Order composer** (places and pays real orders, then hands off to Track or the console); **Surge calculator**; **Shard & session** tools (entity counts, API base copy, docs links, two-step shard reset). |

A ⌘K / Ctrl-K command palette jumps between surfaces, starts scenarios, switches city shards and signs out. The console and rider surfaces support desktop, tablet and phone layouts (bottom tab bar, full-width drawer, touch-safe map tooltips), respect `prefers-reduced-motion`, and keep live regions labelled for assistive tech.

### How it talks to the backend

- **Everything is real API traffic.** The browser uses the same public endpoints, JWT roles and error envelope as any external client; there is no hidden admin backdoor. The console signs in through `POST /api/auth/login` with the documented demo credentials (auto sign-in on first load, manual login gate after sign-out or failure, `401` triggers re-authentication).
- **Scenario engine (`web/src/demo.ts`).** Client-side orchestrator that creates actors via the eval hook and drives real orders: idempotent creation, browser-signed payment webhooks (HMAC-SHA256 with the documented test secret `whsec_aiopen_r2_test` — clearly a demo-only simulator), restaurant acceptance, READY, waiting for real dispatch offers, rider acceptance (single or batch), and live location pings along the route. Each run starts on a fresh spot around the city center on a golden-angle ring, so stale riders or previous orders don't interfere; the surge scenario scales the order wave to the shard's current free supply and cleans up unaccepted orders afterwards. Scenarios are time-compressed for demos (8–10 s) while every state-machine, payment, capacity and dispatch rule still applies.
- **Realtime.** `/track` and the order drawer read `GET /api/orders/:id/track` as an SSE stream over `fetch`, so the `Authorization` header works; a resilient parser reconnects with backoff and the pages also poll as a fallback. Rider offer/order polling and heartbeat intervals are tuned well under the backend's per-actor rate limits.
- **Custom map (`web/src/mapdata.ts`).** The stylized city map is generated deterministically in SVG from the city preset (street grid, blocks, building footprints, parks, lake/river/coast, arterials, district labels) and rendered in local kilometres with real lat/lng projection for markers. It needs no map tiles or API keys and supports all presets (`default`/`blr`, `del`, `mum`, `pun`, `hyd`) plus arbitrary custom shard ids.
- **Persistence.** Admin JWT, city, actors and tracking/rider sessions live in `localStorage` per city shard. Customer tokens are the only credentials placed in share links; admin tokens stay local and are never embedded in URLs.

### Build, run and test

```bash
npm install
npm run build          # builds the frontend into src/generated/web-assets.ts, then bundles dist/index.js
npm run build:web      # frontend only
npm run dev            # rebuilds the frontend, then starts wrangler dev on :8787
npm run test:ui        # headless Chromium smoke test against an isolated "ui-smoke" shard (needs CHROME_PATH or a cached Playwright Chromium)
```

`src/generated/web-assets.ts` is committed so `npm run typecheck`, tests and `wrangler deploy` work from a clean checkout; re-run `npm run build:web` whenever `web/` changes. The UI smoke test covers: empty-shard console with auto sign-in, running the Order journey scenario and seeing the live drawer, opening Track from the run console, grounded AI chat, rider auto-pilot delivering a test order, the scenario lab cards, and shard reset — asserting zero browser console errors.

---

## API contract

Base URL: `https://tomato-live.ag-precisionforge3dprototyping.workers.dev`. All `/api/*` responses are JSON unless noted; errors are consistent:

```json
{
  "error": { "code": "OFFER_EXPIRED", "message": "Offer expired after the 30s response window", "details": { "offer_id": "off_…" } },
  "code": "OFFER_EXPIRED",
  "message": "Offer expired after the 30s response window"
}
```

`details` is optional. HTTP status usage: `400` validation/JSON or invalid city, `401` auth/signature, `403` role/ownership, `404` not found, `405` method, `409` state/conflict/idempotency, `429 RATE_LIMITED` (with `Retry-After` and `X-RateLimit-*`), `500` unexpected.

### Multi-city routing

Every city is its own Durable Object shard. Pick it per request with:

- header `X-City-Id: blr` (sent by every subsequent API call), or
- query `?city=blr` (handy for `EventSource` tracking URLs: `/api/orders/ord_…/track?token=…&city=blr`), or
- no selector → the deployment default `CITY_ID` (`default`), preserving all single-city clients.

City ids are 1–32 characters of `a-z`, `0-9`, `_`, `-` (case-insensitive, normalized to lowercase). Invalid ids fail closed with `400 INVALID_CITY_ID`. Successful proxied responses echo `X-City-Id`. `GET /api/cities/:city/summary` routes straight to that city's DO without needing a header; `GET /api/city/summary?city=<city>` and `X-City-Id` work too. Eval actors, tokens, orders, jobs, surge, rate-limit counters and tracking sockets are all scoped to the selected city. Create actors in the same city you use for orders.

```bash
BASE=https://tomato-live.ag-precisionforge3dprototyping.workers.dev
curl -X POST "$BASE/api/eval/actors" -H 'X-City-Id: blr' -H 'Content-Type: application/json' \
  -d '{"riders":5,"restaurants":1,"customers":2,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}'
curl "$BASE/api/cities/blr/summary"
```

### Auth and roles

HS256 JWTs (`Authorization: Bearer <token>`, or `?token=` for EventSource/tracking) carry `{ sub, role, name?, iat, exp }`. Roles: `customer`, `restaurant`, `rider`, `admin`.

- `POST /api/eval/actors` issues 7-day JWTs for the actors it creates.
- `POST /api/auth/login` with the seeded admin returns a 24-hour admin JWT. Live/demo credentials: `admin@tomato.local` / `tomato-admin-demo` (override with `ADMIN_EMAIL` / `ADMIN_PASSWORD` secrets).
- Tokens are verified with WebCrypto HMAC; tampering, wrong secret, expiry, unknown roles, and malformed tokens → `401`.

### Required endpoints

| Method & path | Auth | Purpose |
| --- | --- | --- |
| `POST /api/eval/actors` | none, `ENABLE_EVAL=true` only | Test hook (below) |
| `GET /api/riders/:id/offers` | rider self or admin | `{ "offers": [{ "offer_id", "order_id", … }] }` — pending, unexpired offers only |
| `POST /api/riders/:id/location` | rider self or admin | Location ping `{"lat": …, "lng": …}` |
| `POST /api/orders` | customer or admin | Create order; requires `Idempotency-Key` |
| `POST /api/orders/:id/status` | role-dependent | State machine transition |
| `POST /api/riders/:id/offers/:offerId/accept` | rider self | Atomic accept; empty/any JSON body accepted |
| `GET /api/orders/:id` | owner roles or admin | Order JSON (includes `id`, `status`, `total`, `eta_seconds`, …) |
| `GET /api/orders/:id/track` | owner roles or admin, `?token=` supported | SSE stream; WebSocket if `Upgrade: websocket` |
| `POST /api/payments/webhook` | `X-Signature` HMAC | Mock payment provider webhook |
| `POST /api/support/ask` | optional bearer; capability `order_id` if omitted | Grounded “where is my order?” / “why is it late?” |
| `GET /api/surge` | none (public pricing) | Live surge multiplier, demand/supply counts and optional `total` payout quote |
| `GET /api/cities/:city/summary` | none (aggregate counters only) | Direct per-city shard summary |

Everything else (extras used by tests/ops): `GET /api/orders`, `POST /api/orders/:id/cancel`, `POST /api/riders/:id/offers/:offerId/decline` (alias `/reject`), `POST /api/riders/:id/batches/:batchId/accept`, `GET /api/riders/:id`, `GET /api/riders/:id/location`, `GET /api/restaurants/:id`, `GET /api/ops/delays`, `POST /api/ops/delays/classify`, `GET /api/dispatch/stats`, `GET /api/city/summary`, `POST /api/eval/reset`, `GET /health`/`/api/health`, `GET /docs`, `GET /openapi.json`. Full schemas are in `/openapi.json`. Rate-limit headers (`X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `X-RateLimit-Bucket`) are included on API responses.

### Eval actors hook

```http
POST /api/eval/actors
Content-Type: application/json

{ "riders": 3, "restaurants": 1, "customers": 2, "near": { "lat": 12.9716, "lng": 77.5946 }, "rider_capacity": 2 }
```

Response `200`:

```json
{
  "riders":      [{ "id": "rdr_…", "token": "eyJ…", "capacity": 2 }],
  "restaurants": [{ "id": "rest_…", "token": "eyJ…" }],
  "customers":   [{ "id": "cust_…", "token": "eyJ…" }]
}
```

Riders and restaurants start exactly at `near` (online at creation with `last_seen = now`). Customers get deterministic destinations 1.6–3.0 km from `near` so ETAs are non-zero; orders may also pass explicit `delivery`/`delivery_lat`/`delivery_lng`, or nested `dropoff`/`destination`. Counts default to 0 and are capped at 1000 each; `rider_capacity` defaults to 2 (1–50). Disabled unless `ENABLE_EVAL=true`. `POST /api/eval/reset` wipes all tables, pending jobs, rate-limit counters and tracking connections for the **selected city** for clean test runs.

### Orders and idempotency

```http
POST /api/orders
Authorization: Bearer <customer token>
Idempotency-Key: order-123
Content-Type: application/json

{
  "restaurant_id": "rest_…",
  "items": [{ "name": "Margherita", "qty": 1, "price": 20 }],
  "total": 20
}
```

- `restaurant_id` defaults to the first restaurant if omitted; `items` may be objects (`qty`/`quantity`, `price`/`unit_price`, or `price_cents`/`unit_price_cents`) or strings, and delivery coordinates may be nested under `delivery`, `dropoff`, `destination`, `delivery_location` or `delivery_address`. `total` is preserved when supplied; otherwise computed from fully priced items (falling back to 0). Number snapshots use one decimal number (`total`).
- Optional: `currency` (3-letter, default `USD`), `estimated_prep_seconds`, `promised_at` (ISO/epoch) or `sla_seconds` (default promise = created + 2700s), delivery coordinates.
- **Idempotency:** scoped to `(customer_id, Idempotency-Key)`. Same key + identical raw body returns the stored original `201` body with `Idempotent-Replayed: true` (even if the order later moved on). Same key + different body → `409 IDEMPOTENCY_KEY_REUSED`. Missing/blank key → `400 IDEMPOTENCY_KEY_REQUIRED`. Failed validations are not persisted, so a corrected retry with the same key is allowed.
- New orders are `PLACED`, `payment_status: "PENDING"`, with an initial ETA (prep allowance + restaurant→customer travel).

Order JSON (trimmed; full schema in OpenAPI):

```json
{
  "id": "ord_…", "status": "READY", "total": 20, "currency": "USD",
  "surge_multiplier": 1.25, "surge_level": "ELEVATED", "surge_fee": 5, "total_with_surge": 25,
  "rider_payout": 5,
  "surge": { "multiplier": 1.25, "level": "ELEVATED", "fee": 5, "total_with_surge": 25,
             "base_rider_payout": 4, "rider_payout": 5, "surge_bonus": 1, "supply_slots": 1, "demand_orders": 2 },
  "payment_status": "SUCCEEDED", "paid": true, "paid_amount": 20, "payment_id": "evt_…",
  "customer_id": "cust_…", "restaurant_id": "rest_…",
  "restaurant": { "id": "rest_…", "name": "Restaurant 1", "lat": 12.9716, "lng": 77.5946 },
  "rider_id": "rdr_…",
  "rider": { "id": "rdr_…", "capacity": 2, "online": true },
  "rider_location": { "lat": 12.9716, "lng": 77.5946, "last_seen": "2026-…Z", "online": true },
  "rider_lat": 12.9716, "rider_lng": 77.5946,
  "batch_id": null, "batch_size": null, "route_sequence": null,
  "items": [{ "name": "Margherita", "qty": 1, "price": 20 }],
  "delivery": { "lat": 12.985…, "lng": 77.5946 },
  "eta_seconds": 229, "eta_minutes": 3.8, "eta_at": "2026-…Z", "distance_remaining_km": 1.6,
  "estimated_prep_seconds": 600, "promised_at": "2026-…Z",
  "created_at": "2026-…Z", "updated_at": "2026-…Z",
  "accepted_at": "2026-…Z", "ready_at": "2026-…Z", "assigned_at": "2026-…Z",
  "picked_up_at": null, "delivered_at": null, "cancelled_at": null, "cancel_reason": null
}
```

`total` is always the base total supplied/computed at creation; surge never rewrites it. `surge_multiplier`, `surge_level`, `surge_fee`, `total_with_surge`, `rider_payout` and the nested `surge` quote are refreshed at `READY` and again when an offer is written (see [Surge-aware assignment](#bonus-surge-aware-assignment)). `eta_seconds` is the remaining ETA derived from the last ETA anchor (`eta_seconds_stored + eta_updated_at - now`); each rider ping recomputes the anchor from the rider's new location. `eta_at` is the wall-clock delivery estimate.

### Order state machine

```
PLACED ──▶ ACCEPTED ──▶ READY ──▶ PICKED_UP ──▶ DELIVERED
  │           │           │
  └───────────┴───────────┴──▶ CANCELLED (role rules below)
```

| Target | Who may request | Preconditions / notes |
| --- | --- | --- |
| `ACCEPTED` | owning `restaurant`, `admin` | only from `PLACED`; **payment_status must be `SUCCEEDED`**, else `409 PAYMENT_REQUIRED` |
| `READY` | owning `restaurant`, `admin` | only from `ACCEPTED`; enqueues async dispatch job and wakes the worker |
| `PICKED_UP` | assigned `rider`, `admin` | only from `READY`; requires `rider_id`; recomputes ETA after pickup |
| `DELIVERED` | assigned `rider`, `admin` | only from `PICKED_UP`; sets ETA 0, frees rider capacity, queues waiting orders |
| `CANCELLED` | customer (own `PLACED` only), owning restaurant (`PLACED`/`ACCEPTED`), admin (any time before `PICKED_UP`) | if a rider was assigned while `READY`, capacity frees and waiting orders are queued; pending offers are cancelled |

Every other transition is `409 ILLEGAL_TRANSITION`, including same-state repeats and anything out of `DELIVERED`/`CANCELLED`. Role/ownership violations are `403 FORBIDDEN`. Status values are case-insensitive on input and always returned uppercase. `POST /api/orders/:id/cancel` is an optional-body alias for `status: "CANCELLED"` with optional `reason`.

### Payment webhook

```http
POST /api/payments/webhook
X-Signature: t=1798368000,v1=<hex hmac>
Content-Type: application/json

{ "id": "evt_123", "type": "payment.succeeded", "data": { "order_id": "ord_…", "amount": 20 } }
```

- Signature is `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<raw body>")`, lowercase/uppercase hex accepted. Verification runs on the exact raw body before JSON parsing. Missing/malformed/forged signatures and timestamps outside ±300s → `401 INVALID_SIGNATURE`.
- Only `payment.succeeded` is accepted (other signed types → `400 UNSUPPORTED_EVENT`). `id` and `data.order_id` are strings; `data.amount` must be a non-negative finite number and is recorded as `paid_amount`. (The signed provider event is authoritative; amount is recorded, not required to equal `total`.)
- Processing is keyed by event `id` in `payments`: an identical replay returns `200 {"received":true,"duplicate":true}` with no state change; the same event id with a different payload → `409 PAYMENT_EVENT_REUSED`; a new event for an already-paid order returns `200 {"duplicate":true,"already_paid":true}` and does not double-apply. Unknown order → `404`; cancelled order → `409 ORDER_CANCELLED`.
- On success the order stays `PLACED` with `payment_status: "SUCCEEDED"`, `paid: true`, `paid_amount`, `payment_id`, and the restaurant may now accept it. No transition can reach `ACCEPTED` without this flag.

### Dispatch

Configuration defaults: dispatch radius `10 km`, offer timeout `30s`, offline threshold `60s`, max 20 no-candidate retries with backoff `2s, 4s, 8s, 16s, 30s…`, rider speed `7 m/s`, READY coalescing window `250 ms`.

1. `READY` computes the order's surge quote and inserts/updates a `DISPATCH_ORDER` row in `jobs` inside the status transaction. The job carries `priority = surge-adjusted rider payout`. A short coalescing window opens at the first waiting `READY` (`now + DISPATCH_DEBOUNCE_MS`); additional `READY` requests arriving in that window share its deadline, so simultaneous orders are ordered by surge/payout rather than by which HTTP request landed first. The DO alarm is set to the earliest `available_at`/offer expiry.
2. `TomatoCore.alarm()` → `runAlarm()`: expires elapsed offers, marks them `EXPIRED`, queues re-dispatch for affected `READY` orders, pops due jobs **ordered by `priority DESC, available_at ASC, id ASC`**, and calls `dispatchOrder` for each. It processes up to 50 jobs per pass, loops while work is due (8s budget), then re-arms the alarm from the minimum of remaining job times and pending offer expiries.
3. `dispatchOrder` (inside one transaction):
   - skips unless the order is `READY`, unassigned, with no active pending offer;
   - recomputes local surge and locks it onto the order/offer;
   - queries online riders (`last_seen >= now - 60s`) in the geohash cells covering the radius, excludes riders who ever had an offer for this order, computes exact haversine distance, filters `capacity - active - pending > 0`, and sorts by distance then insertion order (equal distances);
   - writes a `PENDING` offer for the nearest rider with `expires_at = now + 30s` (and may add a second order to the same route — see below);
   - if no candidate exists, increments `dispatch_rounds` and enqueues a retry up to 20 attempts. Triggers that reset/start retries immediately: an offline rider pinging back online, a rider freeing capacity after delivery/cancellation, and offer expiries.
4. No candidate is ever chosen synchronously in an HTTP request; `GET /api/riders/:id/offers` returns only pending, unexpired offers. When the queue is contended, higher surge-adjusted payout jobs are dispatched first; an already-issued 30-second offer is never preempted.

**Rider availability:** online iff `now - last_seen <= 60s`; the ping handler stores server time. Riders silent beyond 60s are skipped by dispatch. `GET /api/riders/:id` exposes `online`, `status`, `active_orders`, `pending_offers`, `available_capacity`.

**Offer JSON:** `{ offer_id, order_id, status, expires_at, expires_in_seconds, created_at, distance_km, batch_id, batch_size, route_sequence, total, surge_multiplier, surge_level, base_payout, rider_payout, surge_bonus, restaurant_id, order_status, delivery }`. Required keys `offer_id` and `order_id` are always present; payout terms shown on an offer are locked at offer creation.

**Accept result:** `200 { ok: true, accepted: true, offer_id, order_id, rider_id, order: { … } }`. Errors: `404 OFFER_NOT_FOUND` (unknown or another rider's offer), `409 OFFER_EXPIRED`, `409 OFFER_ALREADY_ACCEPTED`, `409 ORDER_NOT_ASSIGNABLE`, `409 ORDER_ALREADY_ASSIGNED`, `409 RIDER_AT_CAPACITY`. A duplicate concurrent accept yields exactly one `200` and one `409`.

### Live tracking (SSE + WebSocket)

`GET /api/orders/:id/track` with a customer owner, restaurant owner, assigned rider, or admin token (`Authorization: Bearer` or `?token=<jwt>` for `EventSource`). Other roles get `403`, missing token `401`.

**SSE** (`Content-Type: text/event-stream`): the stream opens with an unnamed data event `{"type":"snapshot", ...}` immediately; every subsequent event is also an unnamed `data: <json>` block. Comment heartbeats `: keep-alive <ms>` are sent every 15s. Events:

| `type` | When | Notable top-level fields (all events also embed the full `order`) |
| --- | --- | --- |
| `snapshot` | on connect | current order, `eta_seconds`, `rider_location` or `null` |
| `status` | order status transition | `status`, `previous_status`, `eta_seconds`, `rider_location`, `cancel_reason` |
| `payment_succeeded` | valid webhook processed | `payment_status: "SUCCEEDED"`, `event_id` |
| `rider_assigned` | offer accepted | `rider_id`, `assigned_at`, `eta_seconds`, `rider_location` |
| `location` | rider ping while assigned | `rider_location`, `lat`, `lng`, `eta_seconds`, `distance_remaining_km`, `location` |
| `dispatch_update` | an offer expired while the order is still waiting | `message`, `status: "READY"` |

Every payload has `order_id`, `status`, `payment_status`, `rider_id`, `total`, `eta_seconds`, `eta_minutes`, `eta_at`, `distance_remaining_km`, `rider_location`, `lat`, `lng`, `timestamp`, and nested `order`. Example:

```
data: {"type":"location","order_id":"ord_…","status":"PICKED_UP","rider_id":"rdr_…","eta_seconds":85,"eta_at":"2026-…Z","rider_location":{"lat":12.985,"lng":77.6,"last_seen":"2026-…Z","online":true},"lat":12.985,"lng":77.6,"distance_remaining_km":0.59,"order":{…}}

```

Use `curl -N -H "Authorization: Bearer <token>" https://…/api/orders/<id>/track`.

**WebSocket** (bonus): same URL with `Upgrade: websocket` (header, or `?token=` in the URL). The server pushes the identical JSON objects as SSE data; send `ping` to receive `{"type":"pong"}`. Example with `wscat`/browser: `new WebSocket("wss://…/api/orders/<id>/track?token=<jwt>")`.

**ETA model** (`src/lib/geo.ts`): deterministic haversine distance at 7 m/s (~25 km/h). `PLACED`: prep estimate + restaurant→customer. `ACCEPTED`: remaining prep + restaurant→customer. `READY` unassigned: 120s dispatch allowance + restaurant→customer. Once a rider is assigned (`READY` or `PICKED_UP`): 60s pickup/handoff buffer + rider→customer; the formula is continuous across pickup, so an active order never reports 0 before delivery (exact drop-off at the customer still shows 60s until marked `DELIVERED`), and ETA falls as the rider moves toward the customer. `DELIVERED`: 0. Each ping while assigned recomputes the direct remaining ride, persists the anchor, and emits a `location` event.

### Grounded AI support

`POST /api/support/ask` body: `{ "question": "where is my order?", "order_id": "ord_…" }` (aliases: `query`/`message`/`q`/`text`/`prompt`; `orderId`/`order`; optional `intent: "where_is_my_order" | "why_is_it_late"`). With a bearer token, `order_id` is optional (latest visible order is used) and ownership is enforced. Without a token, a random `order_id` acts as a capability.

The agent is a deterministic tool-calling orchestrator (`src/modules/support.ts`): an intent router selects tools, each tool reads live order data, and the answer template only restates tool results. No LLM is required, so it cannot invent a status. The response includes the full tool trace:

```json
{
  "answer": "Order ord_… is READY and waiting because no eligible online rider with free capacity is within 10 km of Restaurant 1 right now. Estimated delivery is in about 6 min (eta_seconds=347).",
  "intent": "why_is_it_late",
  "order_id": "ord_…",
  "status": "READY",
  "payment_status": "SUCCEEDED",
  "eta_seconds": 347,
  "eta_at": "2026-…Z",
  "delayed": true,
  "is_late": false,
  "at_risk": true,
  "delay_reason": "NO_RIDER_AVAILABLE",
  "delay_label": "No online rider with free capacity is within the dispatch radius",
  "delay_classification": { "is_late": false, "at_risk": true, "primary_reason": "NO_RIDER_AVAILABLE", "labels": ["NO_RIDER_AVAILABLE", "DISPATCH_QUEUED"], "severity": "medium", "confidence": 0.95, "evidence": ["…"], "explanation": "…", "minutes_past_due": 0, "forecast_late": false, "promised_at": "…", "eta_seconds": 347 },
  "grounded": true,
  "tool_calls": [
    { "tool": "get_order_status", "arguments": { "order_id": "ord_…" }, "result": { "status": "READY", "payment_status": "SUCCEEDED", "eta_seconds": 347, "…": "…" } },
    { "tool": "get_rider_location", "arguments": { "order_id": "ord_…" }, "result": { "rider_id": null, "location": null } },
    { "tool": "get_offer_history", "arguments": { "order_id": "ord_…" }, "result": { "offer_count": 0, "expired_count": 0, "pending_offer": null, "…": "…" } },
    { "tool": "count_online_riders_near_restaurant", "arguments": { "restaurant_id": "rest_…", "radius_km": 10 }, "result": { "online_riders_with_free_capacity": 0, "online_riders_total": 0, "…": "…" } },
    { "tool": "classify_delay", "arguments": { "order_id": "ord_…" }, "result": { "primary_reason": "NO_RIDER_AVAILABLE", "facts": { "online_riders_in_radius": 0, "expired_offer_count": 0, "…": "…" }, "…": "…" } }
  ]
}
```

Tools: `get_order_status`, `get_rider_location`, `get_offer_history`, `count_online_riders_near_restaurant`, `classify_delay`. `where is my order?` uses order/rider/location/offer/nearby tools; `why is it late?` also calls `classify_delay` and phrases only its real reason. Unknown questions return a grounded status summary plus a note that the agent answers those two questions.

### Delay classification for ops

`src/domain/delay.ts` is deterministic and evidence-based. It takes status/timestamps, live ETA, offer history, rider heartbeat, online-rider count and SLA settings; outputs `{is_late, at_risk, primary_reason, labels, severity, confidence, explanation, evidence, minutes_past_due, forecast_late, promised_at, eta_seconds}`.

Reason codes: `PAYMENT_PENDING`, `AWAITING_RESTAURANT_ACCEPTANCE`, `RESTAURANT_NOT_ACCEPTED`, `PREPARING`, `PREPARATION_DELAY`, `DISPATCHING`, `AWAITING_RIDER_RESPONSE`, `RIDER_OFFER_TIMEOUT`, `NO_RIDER_AVAILABLE`, `RIDER_ASSIGNED`, `RIDER_OFFLINE`, `RIDER_SIGNAL_LOST`, `RIDER_EN_ROUTE_LATE`, `ON_THE_WAY`, `DELIVERED_ON_TIME`, `DELIVERED_LATE`, plus `LATE_DUE_TO_RESTAURANT_ACCEPTANCE`, `LATE_DUE_TO_PREPARATION`, `LATE_DUE_TO_DISPATCH`, `LATE_DUE_TO_PICKUP`, `LATE_DUE_TO_DELIVERY` for delivered-late orders (dominant stage), and `ALREADY_CANCELLED`.

- `GET /api/ops/delays?include_delivered=false&limit=200` (admin): classified active orders, summary counts (`late`, `at_risk`, `on_track`, `by_reason`), sorted late/at-risk first.
- `POST /api/ops/delays/classify` (admin): `{"order_id": "ord_…"}` → real order classification; `{"order_ids": ["…"]}` → batch; `{"text": "rider stuck in traffic"}` (or `reason`/`message`/`complaint`) → keyword taxonomy `WEATHER`, `TRAFFIC`, `RESTAURANT_PREP`, `NO_RIDER_AVAILABLE`, `RIDER_ISSUE`, `PAYMENT_ISSUE`, `ADDRESS_ISSUE`, `PLATFORM_ISSUE`, `PACKAGING_ISSUE`, `UNKNOWN` with confidence and matched keywords.

---

## Bonus: batching two orders on one route

When the nearest eligible rider has at least two free slots, dispatch groups two `READY` orders from the same restaurant into one route:

- **Case 1 (both waiting):** `dispatchOrder` picks the current order plus the oldest other `READY` order from the same restaurant with no pending offer, and creates two `PENDING` offers with the same `batch_id`, `batch_size: 2`, `route_sequence: 1|2`, and one expiry. Pickup is at the same restaurant; drop-offs are served in route order.
- **Case 2 (one already offered):** if the rider already holds a single pending offer from the same restaurant (typical when two `READY` requests land milliseconds apart), the next dispatch merges both into one batch, keeping the existing offer's `expires_at` so the original 30s response window is never extended.
- Offers can still be accepted individually via the normal endpoint, or atomically together via `POST /api/riders/:id/batches/:batchId/accept` → `{ok:true, batch_id, order_ids, orders}`. Batch accept checks `active + pending_batch <= capacity`, claims every offer/order with conditional updates in one transaction, broadcasts `rider_assigned` per order, and rolls back all if any offer expired or any order was taken. The rider's active count is 2 and both orders show `batch_id`, `batch_size: 2`, `route_sequence`.

---

## Bonus: surge-aware assignment

Surge is computed deterministically from live local supply and demand (`src/modules/surge.ts`, enabled with `ENABLE_SURGE=true`):

- **Demand:** paid (`payment_status = SUCCEEDED`), unassigned orders in `PLACED`, `ACCEPTED` or `READY` created within `SURGE_WINDOW_SECONDS` (default 1800s) whose restaurant is inside the dispatch radius (default 10 km, or `?radius_km=` on the quote endpoint).
- **Supply:** sum of free slots (`capacity - active READY/PICKED_UP - pending offers`) of online riders inside the same radius.
- **Multiplier steps:** `ratio = demand / supply_slots` → `<1.5` = 1.0 `NORMAL`, `<2.5` = 1.25 `ELEVATED`, `<4` = 1.5 `HIGH`, `<6` = 2.0 `HIGH`, `<9` = 2.5 `EXTREME`, else 3.0 `EXTREME`. Zero supply with positive demand jumps to the cap; everything is clamped by `SURGE_MAX_MULTIPLIER`.
- **Payouts:** base rider payout = `max(2, 20% of base total)`; surge-adjusted payout = `base × multiplier`, rounded to cents; bonus = difference. The customer's `total` is never mutated: order JSON adds `surge_fee = total × (multiplier - 1)`, `total_with_surge`, `rider_payout`, `surge_level`, `surge_multiplier` and nested `surge` details. Offers lock `base_payout`, `rider_payout`, `surge_bonus`, `surge_multiplier` and `surge_level` at creation.
- **Surge-aware dispatch priority:** `READY` jobs and woken waiting orders get queue `priority = rider_payout` (which already includes surge). The alarm worker drains due jobs `ORDER BY priority DESC`. A 250ms READY coalescing window (`DISPATCH_DEBOUNCE_MS`) makes concurrent `READY` requests share a dispatch deadline, so a higher-surge/higher-payout order wins scarce rider capacity instead of whichever request happened to arrive microseconds earlier. Issued offers are never preempted; after a rider accepts/delivers, the next waiting order is re-prioritized against fresh surge.
- **Pricing API:** `GET /api/surge?lat=…&lng=…&radius_km=10&total=200` returns `{zone, center, enabled, multiplier, level, demand_orders, supply_slots, ratio, radius_km, window_seconds, max_multiplier, computed_at}` and, when `total` is supplied, `{total, fee, total_with_surge, base_rider_payout, rider_payout, surge_bonus, priority}`. Public; rate-limited as `surge_read`. `GET /api/dispatch/stats` reports the active surge configuration.
- **Tested live in integration:** with one rider slot and two paid orders of 10 and 200 in the same zone, `/api/surge` reports `demand_orders=2, supply_slots=1, ratio=2 → 1.25× ELEVATED`; after both become `READY` together, the 200 order (payout 50 vs 2.5) is offered first with `rider_payout=50, surge_bonus=10, surge_fee=50`; the 10 order stays unassigned at 10 total, then is offered at 1.0× after the first delivery frees capacity.

---

## Rate limiting

Every `/api/*` request passes through a fixed-window (60s) limiter inside the selected city's Durable Object before any handler or body parsing runs. Counters live in SQLite (`rate_limits(key, window_start, count)`) and advance with one atomic `INSERT … ON CONFLICT DO UPDATE … RETURNING count, window_start`, so parallel requests cannot lose increments. The bucket key is the authenticated actor (`<role>:<sub>`) where a valid JWT is present; anonymous/login/webhook endpoints are keyed by client IP (`CF-Connecting-IP`, then `X-Forwarded-For`, then local fallback). Invalid tokens are bucketed by IP and still receive `401` from the handler.

| Bucket | Key | Limit / 60s | Applies to |
| --- | --- | --- | --- |
| `login` | IP | 60 | `POST /api/auth/login` (brute-force protection; even the correct password is blocked while limited) |
| `eval` | IP | 600 | `/api/eval/*` (reset clears this city's counters too) |
| `webhook` | IP | 3000 | `POST /api/payments/webhook` |
| `support` | actor or IP | 120 | `POST /api/support/ask` |
| `surge_read` | IP | 300 | `GET /api/surge` |
| `order_create` | actor | 1200 | `POST /api/orders` |
| `location_ping` | actor | 240 | `POST /api/riders/:id/location` |
| `offers_poll` | actor | 1800 | `GET /api/riders/:id/offers` |
| `offer_action` | actor | 300 | accept / decline / reject / batch accept |
| `status_write` | actor | 3000 | `POST /api/orders/:id/status` and `/cancel` |
| `track_connect` | actor | 240 | SSE / WebSocket track connections |
| `ops` | actor | 600 | `/api/ops/*` |
| `read` / `write` | actor or IP | 1800 / 600 | default GETs / other mutations |

Limits are deliberately generous per actor so the 100-rider / 300-order stress profile is unaffected (20 location pings/sec across 100 riders = 12/min each; 300 order creates < 1200/min for one customer; 300 webhooks < 3000/min; 300 status transitions < 3000/min), while a single abusive actor or polling loop is stopped. Every API response carries `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (unix seconds), and `X-RateLimit-Bucket`; errors also keep the standard envelope. Exceeding a bucket returns:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 47
X-RateLimit-Limit: 60
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 1798368047
X-RateLimit-Bucket: login

{ "error": { "code": "RATE_LIMITED", "message": "Rate limit exceeded for bucket 'login'; retry in 47s",
             "details": { "bucket": "login", "limit": 60, "used": 61, "window_seconds": 60, "retry_after_seconds": 47 } },
  "code": "RATE_LIMITED", "message": "Rate limit exceeded for bucket 'login'; retry in 47s" }
```

`RATE_LIMIT_ENABLED=false` disables enforcement (headers are still emitted with remaining equal to the limit). The integration suite drives 60 failed logins (all `401` with `X-RateLimit-Remaining` counting down), asserts the 61st is `429 RATE_LIMITED` with `Retry-After` and limit/remaining/reset/bucket headers, and confirms a valid admin login is also blocked once the bucket is exhausted.

---

## Tests and simulator

```bash
npm install
npm test                    # 33 Vitest unit tests: geo/geohash/ETA, state machine, delay classifier, JWT, webhook signatures, surge/payout priority, city ids, rate-limit rules
npm run test:integration    # 14 end-to-end scenarios against a fresh local wrangler dev (short test clocks)
npm run simulate            # 100 riders, 200 orders, live pings + signed payments + accepts + deliveries
npm run typecheck
npm run test:ui             # 8-check headless UI smoke test (see Frontend section)
```

- `tests/integration.mjs` starts `wrangler dev` on a temporary port and persist directory with `OFFER_TIMEOUT_SECONDS=2`, `RIDER_OFFLINE_SECONDS=6`, `DISPATCH_GRACE_SECONDS=2`, `MAX_DISPATCH_RETRIES=3`; set `BASE_URL=https://…` to run against an existing deployment (long-clock tests are skipped; add `ALLOW_RESET=1` to use `/api/eval/reset` between scenarios).
- Scenarios: docs/health/error/eval validation; idempotent creation + replay/conflict; webhook forged/tampered/stale/replay/reuse/payment gate; full state machine + role + cancellation matrix; nearest-rider dispatch, concurrent duplicate accept, SSE query-token auth, live ETA via location pings, WebSocket snapshot; 30s (2s test) offer expiry → next rider and late-accept rejection; capacity 2 with third order waiting until a delivery frees a slot; offline detection + recovery ping; batching both READY orders on one route; **surge-aware priority** (live `/api/surge` quotes, 1.25× ELEVATED for 2 orders/1 slot, payout 50 vs 2.5, high-payout READY order offered first, low order 1.0× after delivery); **multi-city isolation** (`blr-test` vs `del-test` via `X-City-Id`, wrong-city 404, direct `/api/cities/:city/summary`, invalid city 400); grounded support + ops classification; 12-order/5-rider concurrent race with zero double assignments and zero capacity violations; **rate limiting** (60 login attempts → 401 with countdown headers, 61st → 429 `RATE_LIMITED` + `Retry-After`, correct password also blocked while limited).
- **Simulator** (`scripts/simulate.mjs`): calls `/api/eval/actors` for `RIDERS=100, RESTAURANTS=5, CUSTOMERS=25`, moves every rider (random walk, ping every `PING_INTERVAL_MS=5000`), creates `ORDERS=200` idempotent orders, signs and sends payment webhooks, walks them through `ACCEPTED` → `READY`, polls each rider's offers, accepts, picks up and delivers, and independently tracks order→rider maps and per-rider active counts. Local run result:

  | Run | Result |
  | --- | --- |
  | local `wrangler dev` (200 orders, 100 riders, capacity 2) | 200/200 delivered, 200 pings, 0 double assignments, 0 capacity violations, 12.0s |
  | local `wrangler dev` (300 orders, 100 riders, capacity 2, v1.1 with surge + rate limits) | 300/300 delivered, 200 pings, 0 double assignments, 0 capacity violations, 0 request errors, 10.8s |
  | **live Worker** (300 orders, 100 riders, capacity 2, poll every 2s, v1.1) | 300/300 delivered, 400 pings, 300 offers accepted, 0 double assignments, 0 capacity violations, 0 request errors, 22.6s |

  The live run is within the evaluation target of 100 riders / 300 orders in 2 minutes. State was reset afterwards.

```bash
BASE_URL=http://127.0.0.1:8787 RESET=1 ORDERS=200 RIDERS=100 node scripts/simulate.mjs
BASE_URL=https://tomato-live.ag-precisionforge3dprototyping.workers.dev RESET=1 ORDERS=300 RIDERS=100 POLL_INTERVAL_MS=2000 node scripts/simulate.mjs
```

---

## Configuration and deployment

`wrangler.jsonc` declares the Worker, SQLite Durable Object migration, and non-secret vars. Secrets are set with `wrangler secret put` (or the Cloudflare API on the live deployment):

| Name | Default / live value | Notes |
| --- | --- | --- |
| `JWT_SECRET` | random 32-byte hex on live; local dev fallback | HS256 signing secret; never committed |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` on live | HMAC secret for mock provider events |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | `admin@tomato.local` / `tomato-admin-demo` | demo ops/admin login |
| `ENABLE_EVAL` | `true` | exposes `/api/eval/actors` and `/api/eval/reset` |
| `CITY_ID` | `default` | Default city shard when neither `X-City-Id` nor `?city=` is sent |
| `OFFER_TIMEOUT_SECONDS` | `30` | offer response window |
| `RIDER_OFFLINE_SECONDS` | `60` | silence threshold before a rider is offline |
| `DISPATCH_RADIUS_KM` | `10` | nearest eligible rider search radius |
| `RIDER_SPEED_MPS` | `7` | ETA speed (~25 km/h) |
| `PREP_SECONDS` | `600` | default preparation estimate |
| `PROMISED_DELIVERY_SECONDS` | `2700` | default SLA window for delay classification |
| `ACCEPT_SLA_SECONDS` / `DISPATCH_GRACE_SECONDS` | `120` / `120` | ops delay thresholds |
| `MAX_DISPATCH_RETRIES` | `20` | no-candidate retry cap |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | allowed `|now - t|` |
| `ENABLE_SURGE` | `true` | enables surge multipliers/payout priority (false forces 1.0×) |
| `SURGE_MAX_MULTIPLIER` | `3` | ceiling for surge steps |
| `SURGE_WINDOW_SECONDS` | `1800` | lookback window for unassigned paid demand |
| `DISPATCH_DEBOUNCE_MS` | `250` | READY coalescing window (0 disables coalescing) |
| `RATE_LIMIT_ENABLED` | `true` | false disables 429 enforcement but keeps limit headers |

Fresh deploy:

```bash
npm install
npx wrangler login
npx wrangler secret put JWT_SECRET
npx wrangler secret put PAYMENT_WEBHOOK_SECRET     # whsec_aiopen_r2_test for the evaluation
npx wrangler secret put ADMIN_PASSWORD
npx wrangler deploy                                # builds src/index.ts, applies migration v1, enables workers.dev route
```

`npm run build` rebuilds the embedded frontend and produces `dist/index.js` with esbuild for direct API uploads. Run `npm run build:web` before `wrangler deploy` if you changed anything under `web/`.

> **Workers Free quota note.** On Cloudflare's Workers Free plan, SQLite-backed Durable Objects are capped at 5 million rows read and 100,000 rows written per day per account. If the account exceeds either limit, every Durable Object in that account refuses to start until the limits reset at **00:00 UTC** (the Worker edge, static frontend, `/docs` and `/health` keep working; API calls fail and the console shows a clear quota message). Heavy live simulator or integration runs can exhaust the write budget, so prefer local `wrangler dev` for load tests or use a Workers Paid plan.

SQLite schema migration is idempotent (`CREATE TABLE IF NOT EXISTS` plus `ensureColumn`/`ALTER TABLE ADD COLUMN` for v1.1 surge/payout/priority fields, so existing city DOs upgrade in place without losing data); the DO migration tag `v1` creates the SQLite-backed class (`new_sqlite_classes: ["TomatoCore"]`).

---

## Requirement map and deliberate choices

| Area | Implementation |
| --- | --- |
| Auth/roles/validation/errors/docs | JWT HS256 for customer/restaurant/rider/admin; role+ownership checks; typed validation helpers; one error envelope; `/docs` Swagger UI + `/openapi.json` |
| State machine + idempotency | Pure transition table in `domain/state.ts`; payment gate; cancellation role rules; idempotency table keyed by customer+key with raw-body hash conflict detection |
| Location store | One indexed row per rider (`rider_locations`), geohash-5 cell index, exact haversine refinement, derived 60s online state, ETA fan-out only for active orders |
| Dispatch under concurrency | Durable queue (`jobs` + DO alarm, never in HTTP), serialized `transactionSync`, conditional `UPDATE … RETURNING`, `UNIQUE(order_id, rider_id)`, capacity counted from live orders+offers, priority by surge-adjusted payout with READY coalescing; local 300-order/100-rider sim passes in 10.8s |
| Realtime + ETA | SSE (unnamed JSON `data:` events, snapshot first, 15s heartbeats) and WebSocket on same URL; `location`, `status`, `payment_succeeded`, `rider_assigned`, `dispatch_update`; direct rider→customer ETA with 60s handoff buffer recomputed per ping |
| Payment webhook | Raw-body HMAC-SHA256 with timestamp tolerance; forged/stale → 401; persisted event ids; duplicate → 200 no-op, id reuse with different payload → 409; `ACCEPTED` blocked until paid |
| AI support + ops | Deterministic tool-calling agent with full trace; no status invented; ops overview/classify endpoints with order-based and text taxonomies |
| Bonus | 2-order batch on one rider/route (READY-before-dispatch and merge-with-existing-offer cases); **surge-aware payout priority** (`/api/surge` quotes, surge fee/payout fields, 1.25× test and high-payout-first dispatch); **fixed-window rate limiting** (per-actor/IP buckets, atomic SQLite counters, 429 + Retry-After + X-RateLimit headers); 12-order race test; 100-rider moving simulator |
| Multi-city | One isolated Durable Object per city selected by `X-City-Id`/`?city=` (default `CITY_ID`); direct `/api/cities/:city/summary` routing; two-city isolation integration test; responses echo `X-City-Id` |
| Frontend | Preact + TypeScript SPA served from the same Worker: dispatch console with procedural SVG map, live SSE order drawer, surge calculator, delay monitor; customer tracking page with shareable links and grounded AI chat; rider app with countdown offers, batching, heartbeats and auto-pilot; scenario lab with scripted runs, actor forge, order composer and shard reset; responsive layouts and headless UI smoke test (`npm run test:ui`) |

Deliberate limits, stated plainly:

- **Multi-city sharding is implemented; intra-city sharding is the next horizon.** Each city already runs in its own DO/shard with independent state, queue, alarms and rate limits; adding a city needs no deploy. Within a single very large city, location writes and dispatch would be sharded by geohash cell with Redis GEO/PostGIS + a partitioned queue as described in [How do location writes scale?](#how-do-location-writes-scale). The transaction and contract logic remain the correctness core.
- **No real menu/catalog or password registration** is implemented; the eval hook issues actor JWTs and admin login is a seeded demo credential. Item names/prices come from the order body.
- **Support agent is deterministic rather than LLM-generated.** This is a feature for groundedness: every sentence is templated from tool results and the full tool trace is returned. Swapping in an LLM tool-calling loop would preserve the tool layer.
- **Payments are a mock provider**; refunds/partial capture are out of scope. Payment success records the reported amount; the signed event is authoritative. Surge fees/payouts are computed and reported, not charged through the mock webhook; `total` stays the base total.
- **SSE/WebSocket fan-out is in-memory inside the DO**; clients that reconnect get a fresh snapshot. The hub cleans up on stream cancellation/abort and heartbeat failures.
- **The frontend is a demo console, not a production consumer app.** Admin sign-in auto-fills the documented demo credentials; payments in scenarios are simulated in the browser with the documented test webhook secret; rider sign-in uses eval-actor tokens instead of phone OTP; the map is a synthetic SVG illustration rather than real street tiles. All of these sit behind the same APIs a production client would call.
- **Rate limiter is fixed-window per city DO**, not a globally distributed limiter across cities; that matches the per-city shard isolation and needs no external store. An attacker spreading requests across many city ids gets separate per-actor buckets in each city.
