# Tomato Live — order dispatch & live tracking backend

A single deployable backend for Tomato's city delivery marketplace: idempotent ordering, a payment-gated order state machine, geo-indexed rider location pings, queue-driven nearest-rider dispatch with 30-second offers and capacity limits, realtime customer tracking with live ETAs, signed payment webhooks, grounded AI support, ops delay classification, and 2-order route batching.

- **Live API:** <https://tomato-live.ag-precisionforge3dprototyping.workers.dev>
- **Interactive docs:** <https://tomato-live.ag-precisionforge3dprototyping.workers.dev/docs>
- **OpenAPI 3 JSON:** <https://tomato-live.ag-precisionforge3dprototyping.workers.dev/openapi.json>
- **GitHub:** <https://github.com/suryansh8x/tomato-live>

Deployment flags on the live URL: `ENABLE_EVAL=true`, `OFFER_TIMEOUT_SECONDS=30`, `RIDER_OFFLINE_SECONDS=60`, `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`, `ADMIN_EMAIL=admin@tomato.local`, `ADMIN_PASSWORD=tomato-admin-demo`.

---

## Architecture

One Cloudflare Worker deployment contains a thin HTTP edge and one city coordinator Durable Object (`TomatoCore`) with an embedded SQLite database, a durable job table, an alarm-driven dispatch worker, and an in-memory SSE/WebSocket hub.

```
Client / rider app / restaurant / payment provider
                    │  HTTPS + JWT, SSE or WebSocket
                    ▼
        Worker (src/index.ts)  ──  /docs, /openapi.json, /health, CORS
                    │  /api/* forwarded to one city DO
                    ▼
   ┌───────────────────────────────────────────────────────────────┐
   │ TomatoCore Durable Object (src/core.ts)                      │
   │  SQLite: orders, offers, jobs, riders + rider_locations,     │
   │          idempotency, payments, restaurants, customers        │
   │  src/app.ts router + modules/                                 │
   │   orders · riders · dispatch · payments · support · ops ·    │
   │   queue · realtime                                            │
   └───────────────────────────────────────────────────────────────┘
```

Why this shape:

- **Atomic invariants without distributed locks.** A Durable Object handles one event at a time and `transactionSync` wraps every state change. Dispatch, offer acceptance, capacity accounting, and idempotency are decided inside one SQLite transaction. Conditional `UPDATE … RETURNING` statements are the final guard.
- **Dispatch is never inside an HTTP request.** `POST /api/orders/:id/status` with `READY` only inserts a job into `jobs` and sets an alarm. The alarm handler (`runAlarm` → `dispatchOrder`) chooses riders, writes offers, expires offers, and re-offers. `POST …/accept` only flips an already-created offer to accepted.
- **One deployable, no external services.** SQLite in the DO replaces a separate Redis/Postgres pair for this city scale; the location store uses an indexed geohash-5 cell column, and the durable lease-free queue is the `jobs` table. See [Location write scaling](#location-store-and-how-writes-scale) for how this maps to Redis GEO/PostGIS at larger scale.

Source layout:

| Path | Role |
| --- | --- |
| `src/index.ts` | Worker entry: landing, `/docs`, `/openapi.json`, `/health`, CORS, proxy `/api/*` to the DO |
| `src/core.ts` | Durable Object: schema, SQL helpers, SSE/WebSocket stream opening, alarm hook |
| `src/app.ts` | Router + all HTTP handlers, auth/JWT checks, validation, error envelope |
| `src/modules/orders.ts` | Order creation/idempotency, ETA recomputation, serialization, state transitions |
| `src/modules/dispatch.ts` | Durable queue worker, geohash candidate query, offers, expiry, batching |
| `src/modules/riders.ts` | Location ingestion, ETA fan-out, offers list, atomic accept, batch accept |
| `src/modules/payments.ts` | Signed webhook verification, idempotent processing, payment gate |
| `src/modules/support.ts` | Grounded tool-calling support agent |
| `src/modules/ops.ts` | Ops delay classification endpoints |
| `src/domain/state.ts`, `delay.ts` | Pure state machine rules and evidence-based delay classifier |
| `src/lib/*` | JWT, HMAC/webhook signatures, geohash + haversine + ETA, validation, errors |
| `src/openapi.ts`, `src/docs.ts` | OpenAPI document and Swagger UI page |
| `tests/unit/*` | 27 Vitest unit tests |
| `tests/integration.mjs` | 11 end-to-end scenarios (races, expiry, capacity, offline, SSE/WS, webhook, support) |
| `scripts/simulate.mjs` | 100-rider / 200-order moving-rider simulator |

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

Current implementation (single city, zero external infrastructure):

- Each ping is a **single-row upsert** into `rider_locations(rider_id PK, lat, lng, geo_cell, last_seen)`. There is no per-ping history table, so write amplification is one row per 5 seconds per rider — 20 writes/sec for 100 riders, trivial for SQLite-in-a-DO.
- `geo_cell` is a precision-5 geohash (~4.9 km × 4.9 km cell at Bengaluru) with an index. Nearest-rider lookup computes the cell range covering the 10 km dispatch radius, queries `WHERE geo_cell IN (≤36 cells) AND last_seen >= cutoff`, then applies exact haversine distance and capacity/candidate filters. It never scans all riders or all historical pings.
- A ping only fans out ETA recalculation to that rider's active orders (usually 0–2 rows) and pushes SSE/WebSocket `location` events directly from the DO; it does not rebuild order timelines.
- Online state is derived, not written: online iff `now - last_seen <= 60s`. Dispatch filters on `last_seen >= now - 60s`. A ping from an offline rider (or a rider freeing capacity via delivery) enqueues waiting `READY` orders.

Scaling past one city coordinator: shard by `CITY_ID` (already a DO name key) and, inside a city, by geohash-5 cell for location rows. The ping path is then a Redis `GEOADD`/`GEOSEARCH` (or PostGIS `GEOGRAPHY(Point)` + GiST) with `last_seen` TTLs; the dispatch worker consumes `READY`/expiry events from a queue (SQS/Kafka/Redis Streams), claims offers using a Lua script or `UPDATE … WHERE status='PENDING'`, and publishes tracking events through Redis Pub/Sub or a fan-out service. The order/offer/capacity logic and the API contract stay the same — only the location store and event bus are swapped.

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

`details` is optional. HTTP status usage: `400` validation/JSON, `401` auth/signature, `403` role/ownership, `404` not found, `405` method, `409` state/conflict/idempotency, `500` unexpected.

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

Everything else (extras used by tests/ops): `GET /api/orders`, `POST /api/orders/:id/cancel`, `POST /api/riders/:id/offers/:offerId/decline` (alias `/reject`), `POST /api/riders/:id/batches/:batchId/accept`, `GET /api/riders/:id`, `GET /api/riders/:id/location`, `GET /api/restaurants/:id`, `GET /api/ops/delays`, `POST /api/ops/delays/classify`, `GET /api/dispatch/stats`, `POST /api/eval/reset`, `GET /health`/`/api/health`, `GET /docs`, `GET /openapi.json`. Full schemas are in `/openapi.json`.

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

Riders and restaurants start exactly at `near` (online at creation with `last_seen = now`). Customers get deterministic destinations 1.6–3.0 km from `near` so ETAs are non-zero; orders may also pass explicit `delivery`/`delivery_lat`/`delivery_lng`, or nested `dropoff`/`destination`. Counts default to 0 and are capped at 1000 each; `rider_capacity` defaults to 2 (1–50). Disabled unless `ENABLE_EVAL=true`. `POST /api/eval/reset` wipes all tables, pending jobs and tracking connections for clean test runs.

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

`eta_seconds` is the remaining ETA derived from the last ETA anchor (`eta_seconds_stored + eta_updated_at - now`); each rider ping recomputes the anchor from the rider's new location. `eta_at` is the wall-clock delivery estimate.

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

Configuration defaults: dispatch radius `10 km`, offer timeout `30s`, offline threshold `60s`, max 20 no-candidate retries with backoff `2s, 4s, 8s, 16s, 30s…`, rider speed `7 m/s`.

1. `READY` inserts/updates a `DISPATCH_ORDER` row in `jobs` inside the status transaction and sets the DO alarm to the earliest `available_at`/offer expiry.
2. `TomatoCore.alarm()` → `runAlarm()`: expires elapsed offers, marks them `EXPIRED`, queues re-dispatch for affected `READY` orders, pops due jobs, and calls `dispatchOrder` for each. It processes up to 50 jobs per pass, loops while work is due (8s budget), then re-arms the alarm from the minimum of remaining job times and pending offer expiries.
3. `dispatchOrder` (inside one transaction):
   - skips unless the order is `READY`, unassigned, with no active pending offer;
   - queries online riders (`last_seen >= now - 60s`) in the geohash cells covering the radius, excludes riders who ever had an offer for this order, computes exact haversine distance, and filters `capacity - active - pending > 0`; sorts by distance then rider id;
   - writes a `PENDING` offer for the nearest rider with `expires_at = now + 30s` (and, as a bonus, may add a second order to the same route — see below);
   - if no candidate exists, increments `dispatch_rounds` and enqueues a retry up to 20 attempts. Triggers that reset/start retries immediately: an offline rider pinging back online, a rider freeing capacity after delivery/cancellation, and offer expiries.
4. No candidate is ever chosen synchronously in an HTTP request; `GET /api/riders/:id/offers` returns only pending, unexpired offers.

**Rider availability:** online iff `now - last_seen <= 60s`; the ping handler stores server time. Riders silent beyond 60s are skipped by dispatch. `GET /api/riders/:id` exposes `online`, `status`, `active_orders`, `pending_offers`, `available_capacity`.

**Offer JSON:** `{ offer_id, order_id, status, expires_at, expires_in_seconds, created_at, distance_km, batch_id, batch_size, route_sequence, total, restaurant_id, order_status, delivery }`. Required keys `offer_id` and `order_id` are always present.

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

## Tests and simulator

```bash
npm install
npm test                    # 27 Vitest unit tests: geo/geohash/ETA, state machine, delay classifier, JWT, webhook signatures
npm run test:integration    # 11 end-to-end scenarios against a fresh local wrangler dev (short test clocks)
npm run simulate            # 100 riders, 200 orders, live pings + signed payments + accepts + deliveries
npm run typecheck
```

- `tests/integration.mjs` starts `wrangler dev` on a temporary port and persist directory with `OFFER_TIMEOUT_SECONDS=2`, `RIDER_OFFLINE_SECONDS=6`, `DISPATCH_GRACE_SECONDS=2`, `MAX_DISPATCH_RETRIES=3`; set `BASE_URL=https://…` to run against an existing deployment (long-clock tests are skipped; add `ALLOW_RESET=1` to use `/api/eval/reset` between scenarios).
- Scenarios: docs/health/error/eval validation; idempotent creation + replay/conflict; webhook forged/tampered/stale/replay/reuse/payment gate; full state machine + role + cancellation matrix; nearest-rider dispatch, concurrent duplicate accept, SSE query-token auth, live ETA via location pings, WebSocket snapshot; 30s (2s test) offer expiry → next rider and late-accept rejection; capacity 2 with third order waiting until a delivery frees a slot; offline detection + recovery ping; batching both READY orders on one route; grounded support + ops classification; 12-order/5-rider concurrent race with zero double assignments and zero capacity violations.
- **Simulator** (`scripts/simulate.mjs`): calls `/api/eval/actors` for `RIDERS=100, RESTAURANTS=5, CUSTOMERS=25`, moves every rider (random walk, ping every `PING_INTERVAL_MS=5000`), creates `ORDERS=200` idempotent orders, signs and sends payment webhooks, walks them through `ACCEPTED` → `READY`, polls each rider's offers, accepts, picks up and delivers, and independently tracks order→rider maps and per-rider active counts. Local run result:

  | Run | Result |
  | --- | --- |
  | local `wrangler dev` (200 orders, 100 riders, capacity 2) | 200/200 delivered, 200 pings, 0 double assignments, 0 capacity violations, 12.0s |
  | local `wrangler dev` (300 orders, 100 riders, capacity 2) | 300/300 delivered, 300 pings, 0 double assignments, 0 capacity violations, 16.7s |
  | **live Worker** (300 orders, 100 riders, capacity 2, poll every 2s) | 300/300 delivered, 500 pings, 300 offers accepted, 0 double assignments, 0 capacity violations, 0 request errors, 27.9s |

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
| `CITY_ID` | `default` | Durable Object name key; set per city to shard |
| `OFFER_TIMEOUT_SECONDS` | `30` | offer response window |
| `RIDER_OFFLINE_SECONDS` | `60` | silence threshold before a rider is offline |
| `DISPATCH_RADIUS_KM` | `10` | nearest eligible rider search radius |
| `RIDER_SPEED_MPS` | `7` | ETA speed (~25 km/h) |
| `PREP_SECONDS` | `600` | default preparation estimate |
| `PROMISED_DELIVERY_SECONDS` | `2700` | default SLA window for delay classification |
| `ACCEPT_SLA_SECONDS` / `DISPATCH_GRACE_SECONDS` | `120` / `120` | ops delay thresholds |
| `MAX_DISPATCH_RETRIES` | `20` | no-candidate retry cap |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | allowed `|now - t|` |

Fresh deploy:

```bash
npm install
npx wrangler login
npx wrangler secret put JWT_SECRET
npx wrangler secret put PAYMENT_WEBHOOK_SECRET     # whsec_aiopen_r2_test for the evaluation
npx wrangler secret put ADMIN_PASSWORD
npx wrangler deploy                                # builds src/index.ts, applies migration v1, enables workers.dev route
```

`npm run build` produces `dist/index.js` with esbuild for direct API uploads. SQLite schema migration is idempotent (`CREATE TABLE IF NOT EXISTS`) and the DO migration tag `v1` creates the SQLite-backed class (`new_sqlite_classes: ["TomatoCore"]`).

---

## Requirement map and deliberate choices

| Area | Implementation |
| --- | --- |
| Auth/roles/validation/errors/docs | JWT HS256 for customer/restaurant/rider/admin; role+ownership checks; typed validation helpers; one error envelope; `/docs` Swagger UI + `/openapi.json` |
| State machine + idempotency | Pure transition table in `domain/state.ts`; payment gate; cancellation role rules; idempotency table keyed by customer+key with raw-body hash conflict detection |
| Location store | One indexed row per rider (`rider_locations`), geohash-5 cell index, exact haversine refinement, derived 60s online state, ETA fan-out only for active orders |
| Dispatch under concurrency | Durable queue (`jobs` + DO alarm, never in HTTP), serialized `transactionSync`, conditional `UPDATE … RETURNING`, `UNIQUE(order_id, rider_id)`, capacity counted from live orders+offers; local 300-order/100-rider sim passes in 16.7s |
| Realtime + ETA | SSE (unnamed JSON `data:` events, snapshot first, 15s heartbeats) and WebSocket on same URL; `location`, `status`, `payment_succeeded`, `rider_assigned`, `dispatch_update`; route-aware ETA recomputed per ping |
| Payment webhook | Raw-body HMAC-SHA256 with timestamp tolerance; forged/stale → 401; persisted event ids; duplicate → 200 no-op, id reuse with different payload → 409; `ACCEPTED` blocked until paid |
| AI support + ops | Deterministic tool-calling agent with full trace; no status invented; ops overview/classify endpoints with order-based and text taxonomies |
| Bonus | 2-order batch on one rider/route (both READY-before-dispatch and merge-with-existing-offer cases); individual or atomic batch accept; 12-order race test; 100-rider moving simulator |

Deliberate limits, stated plainly:

- **One Durable Object per city** is intentional for this evaluation's single-city, 300-order scale. The geohash-indexed location table and serialized transaction model are the correctness core; multi-city scaling is a sharding/Redis-GEO change described above, not hidden behind a leaky abstraction.
- **No real menu/catalog or password registration** is implemented; the eval hook issues actor JWTs and admin login is a seeded demo credential. Item names/prices come from the order body.
- **Support agent is deterministic rather than LLM-generated.** This is a feature for groundedness: every sentence is templated from tool results and the full tool trace is returned. Swapping in an LLM tool-calling loop would preserve the tool layer.
- **Payments are a mock provider**; refunds/partial capture are out of scope. Payment success records the reported amount; the signed event is authoritative.
- **SSE/WebSocket fan-out is in-memory inside the DO**; clients that reconnect get a fresh snapshot. The hub cleans up on stream cancellation/abort and heartbeat failures.
- **Lookup stores are single-city SQLite**, so point-in-time read scaling is bounded by one DO's throughput; the scale path is sharding location cells + queue fan-out as described in the location section.
