import type { Env } from "./env";

/** OpenAPI 3.0 document served at /openapi.json and rendered by /docs. */
export function openapiDocument(_env: Env, url: URL) {
  const errorRef = { $ref: "#/components/schemas/Error" };
  const bearer = [{ bearerAuth: [] }];
  const jsonError = (description: string) => ({
    description,
    content: { "application/json": { schema: errorRef } },
  });
  const jsonOk = (description: string, schema: unknown) => ({
    description,
    content: { "application/json": { schema } },
  });
  const orderRef = { $ref: "#/components/schemas/Order" };

  return {
    openapi: "3.0.3",
    info: {
      title: "Tomato Live API",
      version: "1.1.0",
      description:
        "Multi-city order dispatch and live tracking backend. Idempotent order placement, payment-gated state machine, geo-indexed rider locations, queue-driven nearest-rider dispatch with 30s offers, surge-aware priority and payouts, 2-order route batching, SSE/WebSocket tracking with live ETA, signed payment webhook, rate limiting, grounded tool-calling support and ops delay classification.\n\n**Errors** always use `{ \"error\": { \"code\", \"message\", \"details?\" }, \"code\", \"message\" }`. HTTP 429 `RATE_LIMITED` includes `Retry-After` and `X-RateLimit-*` headers.\n\n**Auth** uses HS256 JWTs (`Authorization: Bearer <token>`). Eval tokens come from `POST /api/eval/actors`; admin tokens from `POST /api/auth/login`. The tracking endpoint also accepts `?token=<jwt>` for `EventSource`.\n\n**Multi-city routing:** every city is a separate Durable Object shard. Select one with header `X-City-Id: <city>` or query `?city=<city>` (1-32 chars `a-z0-9_-`); omitting it uses `CITY_ID` (default `default`). Responses echo `X-City-Id`; `GET /api/cities/{city}/summary` routes to that city directly.\n\n**Rate limits:** per-actor or per-IP fixed 60s windows (for example login 60/min/IP, location pings 120/min/rider, offer polling 600/min/rider, order creation 1000/min/customer, webhook 3000/min/IP, support 60/min).",
    },
    servers: [{ url: url.origin }],
    tags: [
      { name: "Auth" },
      { name: "Eval" },
      { name: "Orders" },
      { name: "Riders" },
      { name: "Payments" },
      { name: "Support" },
      { name: "Ops" },
      { name: "Pricing" },
      { name: "Cities" },
    ],
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      },
      schemas: {
        Error: {
          type: "object",
          required: ["error", "code", "message"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: {
                code: { type: "string", example: "OFFER_EXPIRED" },
                message: { type: "string" },
                details: { type: "object", additionalProperties: true },
              },
            },
            code: { type: "string" },
            message: { type: "string" },
          },
        },
        LatLng: {
          type: "object",
          required: ["lat", "lng"],
          properties: {
            lat: { type: "number", minimum: -90, maximum: 90, example: 12.9716 },
            lng: { type: "number", minimum: -180, maximum: 180, example: 77.5946 },
          },
        },
        EvalActorsRequest: {
          type: "object",
          properties: {
            riders: { type: "integer", minimum: 0, maximum: 1000, default: 0 },
            restaurants: { type: "integer", minimum: 0, maximum: 1000, default: 0 },
            customers: { type: "integer", minimum: 0, maximum: 1000, default: 0 },
            near: { $ref: "#/components/schemas/LatLng" },
            rider_capacity: { type: "integer", minimum: 1, maximum: 50, default: 2 },
          },
        },
        EvalActorsResponse: {
          type: "object",
          required: ["riders", "restaurants", "customers"],
          properties: {
            riders: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "token", "capacity"],
                properties: { id: { type: "string" }, token: { type: "string" }, capacity: { type: "integer" } },
              },
            },
            restaurants: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "token"],
                properties: { id: { type: "string" }, token: { type: "string" } },
              },
            },
            customers: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "token"],
                properties: { id: { type: "string" }, token: { type: "string" } },
              },
            },
          },
        },
        OrderItem: {
          type: "object",
          properties: { name: { type: "string" }, qty: { type: "number" }, price: { type: "number" } },
          additionalProperties: true,
        },
        CreateOrderRequest: {
          type: "object",
          properties: {
            restaurant_id: { type: "string", description: "Any seeded restaurant; defaults to the first restaurant." },
            items: { type: "array", items: { $ref: "#/components/schemas/OrderItem" } },
            total: { type: "number", minimum: 0, description: "Order total. If omitted, computed from priced items." },
            currency: { type: "string", default: "USD" },
            delivery: { $ref: "#/components/schemas/LatLng", description: "Delivery destination; defaults to the customer's seeded location." },
            delivery_lat: { type: "number" },
            delivery_lng: { type: "number" },
            estimated_prep_seconds: { type: "integer", minimum: 0, maximum: 7200 },
            promised_at: { type: "string", format: "date-time" },
            sla_seconds: { type: "integer", minimum: 1, description: "Alternative to promised_at; default 2700s." },
          },
        },
        Order: {
          type: "object",
          required: ["id", "status", "total"],
          properties: {
            id: { type: "string", example: "ord_1a2b3c4d5e6f7a8b9c0d" },
            status: { type: "string", enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"] },
            total: { type: "number", example: 24.5, description: "Base order total as supplied/computed; never modified by surge." },
            surge_multiplier: { type: "number", example: 1.25 },
            surge_level: { type: "string", enum: ["NORMAL", "ELEVATED", "HIGH", "EXTREME"] },
            surge_fee: { type: "number", example: 6.13, description: "Informational surge fee = total * (multiplier - 1)." },
            total_with_surge: { type: "number", example: 30.63 },
            rider_payout: { type: "number", example: 6.25, description: "Surge-adjusted rider payout locked into the latest offer." },
            surge: {
              type: "object",
              properties: {
                multiplier: { type: "number" },
                level: { type: "string" },
                fee: { type: "number" },
                total_with_surge: { type: "number" },
                base_rider_payout: { type: "number" },
                rider_payout: { type: "number" },
                surge_bonus: { type: "number" },
                supply_slots: { type: "integer" },
                demand_orders: { type: "integer" },
              },
            },
            currency: { type: "string", example: "USD" },
            payment_status: { type: "string", enum: ["PENDING", "SUCCEEDED"] },
            paid: { type: "boolean" },
            paid_amount: { type: "number", nullable: true },
            payment_id: { type: "string", nullable: true },
            customer_id: { type: "string" },
            restaurant_id: { type: "string" },
            restaurant: { type: "object", additionalProperties: true },
            rider_id: { type: "string", nullable: true },
            rider: { type: "object", nullable: true, additionalProperties: true },
            rider_location: {
              type: "object",
              nullable: true,
              properties: {
                lat: { type: "number" },
                lng: { type: "number" },
                last_seen: { type: "string", format: "date-time" },
                online: { type: "boolean" },
              },
            },
            batch_id: { type: "string", nullable: true },
            batch_size: { type: "integer", nullable: true },
            route_sequence: { type: "integer", nullable: true },
            items: { type: "array", items: { type: "object", additionalProperties: true } },
            delivery: { $ref: "#/components/schemas/LatLng" },
            eta_seconds: { type: "integer", nullable: true, description: "Remaining ETA in seconds, anchored to eta_at." },
            eta_minutes: { type: "number", nullable: true },
            eta_at: { type: "string", format: "date-time", nullable: true },
            distance_remaining_km: { type: "number", nullable: true },
            promised_at: { type: "string", format: "date-time" },
            created_at: { type: "string", format: "date-time" },
            updated_at: { type: "string", format: "date-time" },
            accepted_at: { type: "string", format: "date-time", nullable: true },
            ready_at: { type: "string", format: "date-time", nullable: true },
            assigned_at: { type: "string", format: "date-time", nullable: true },
            picked_up_at: { type: "string", format: "date-time", nullable: true },
            delivered_at: { type: "string", format: "date-time", nullable: true },
            cancelled_at: { type: "string", format: "date-time", nullable: true },
            cancel_reason: { type: "string", nullable: true },
          },
        },
        StatusUpdateRequest: {
          type: "object",
          required: ["status"],
          properties: {
            status: { type: "string", enum: ["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"], description: "Case-insensitive." },
            reason: { type: "string", maxLength: 500, description: "Optional cancellation reason." },
          },
        },
        RiderLocationRequest: {
          type: "object",
          required: ["lat", "lng"],
          properties: {
            lat: { type: "number", minimum: -90, maximum: 90 },
            lng: { type: "number", minimum: -180, maximum: 180 },
          },
        },
        Offer: {
          type: "object",
          required: ["offer_id", "order_id"],
          properties: {
            offer_id: { type: "string" },
            order_id: { type: "string" },
            expires_at: { type: "string", format: "date-time" },
            expires_in_seconds: { type: "integer" },
            created_at: { type: "string", format: "date-time" },
            distance_km: { type: "number" },
            batch_id: { type: "string", nullable: true },
            batch_size: { type: "integer" },
            route_sequence: { type: "integer" },
            total: { type: "number", nullable: true },
            surge_multiplier: { type: "number", example: 1.25 },
            surge_level: { type: "string", example: "ELEVATED" },
            base_payout: { type: "number", example: 5 },
            rider_payout: { type: "number", example: 6.25 },
            surge_bonus: { type: "number", example: 1.25 },
            restaurant_id: { type: "string", nullable: true },
            order_status: { type: "string", nullable: true },
          },
        },
        PaymentWebhookEvent: {
          type: "object",
          required: ["id", "type", "data"],
          properties: {
            id: { type: "string", example: "evt_123" },
            type: { type: "string", enum: ["payment.succeeded"] },
            data: {
              type: "object",
              required: ["order_id", "amount"],
              properties: { order_id: { type: "string" }, amount: { type: "number", example: 24.5 } },
            },
          },
        },
        DelayClassification: {
          type: "object",
          properties: {
            is_late: { type: "boolean" },
            at_risk: { type: "boolean" },
            primary_reason: { type: "string", example: "RIDER_OFFER_TIMEOUT" },
            labels: { type: "array", items: { type: "string" } },
            severity: { type: "string", enum: ["none", "low", "medium", "high"] },
            confidence: { type: "number" },
            explanation: { type: "string" },
            evidence: { type: "array", items: { type: "string" } },
            minutes_past_due: { type: "number" },
            forecast_late: { type: "boolean" },
            promised_at: { type: "string", format: "date-time" },
            eta_seconds: { type: "integer", nullable: true },
          },
        },
        SupportAnswer: {
          type: "object",
          required: ["answer", "order_id", "status", "grounded", "tool_calls"],
          properties: {
            answer: { type: "string" },
            intent: { type: "string", enum: ["where_is_my_order", "why_is_it_late", "status_summary"] },
            order_id: { type: "string" },
            status: { type: "string" },
            payment_status: { type: "string" },
            eta_seconds: { type: "integer", nullable: true },
            eta_at: { type: "string", nullable: true },
            delayed: { type: "boolean" },
            is_late: { type: "boolean" },
            at_risk: { type: "boolean" },
            delay_reason: { type: "string", nullable: true },
            delay_label: { type: "string", nullable: true },
            delay_classification: { allOf: [{ $ref: "#/components/schemas/DelayClassification" }], nullable: true },
            grounded: { type: "boolean", enum: [true] },
            tool_calls: {
              type: "array",
              items: {
                type: "object",
                properties: { tool: { type: "string" }, arguments: { type: "object" }, result: { type: "object" } },
              },
            },
          },
        },
      },
    },
    paths: {
      "/api/health": {
        get: { tags: ["Ops"], summary: "Health check", responses: { "200": jsonOk("Service is healthy", { type: "object", properties: { status: { type: "string" } } }) } },
      },
      "/api/auth/login": {
        post: {
          tags: ["Auth"],
          summary: "Admin login (seeded admin, returns a JWT)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["email", "password"],
                  properties: { email: { type: "string", example: "admin@tomato.local" }, password: { type: "string" } },
                },
              },
            },
          },
          responses: {
            "200": jsonOk("Admin JWT", { type: "object", properties: { token: { type: "string" }, role: { type: "string" }, expires_in: { type: "integer" } } }),
            "401": jsonError("Invalid credentials"),
          },
        },
      },
      "/api/eval/actors": {
        post: {
          tags: ["Eval"],
          summary: "Test hook: create riders, restaurants and customers near a point",
          description: "Enabled only when ENABLE_EVAL=true. Riders and restaurants start exactly at `near`; customers get deterministic destinations 1.6–3.0 km away. All tokens are HS256 JWTs.",
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/EvalActorsRequest" } } } },
          responses: {
            "200": jsonOk("Created actors", { $ref: "#/components/schemas/EvalActorsResponse" }),
            "400": jsonError("Validation error"),
            "404": jsonError("Eval hooks disabled (ENABLE_EVAL != true)"),
          },
        },
      },
      "/api/eval/reset": {
        post: {
          tags: ["Eval"],
          summary: "Test hook: wipe all orders, riders, offers, jobs and payments",
          responses: { "200": jsonOk("Reset complete", { type: "object", properties: { ok: { type: "boolean" }, reset: { type: "boolean" } } }) },
        },
      },
      "/api/orders": {
        post: {
          tags: ["Orders"],
          summary: "Create an order (idempotent, payment pending)",
          security: bearer,
          parameters: [
            {
              name: "Idempotency-Key",
              in: "header",
              required: true,
              schema: { type: "string", maxLength: 200 },
              description: "Scoped per customer. Same key + same raw body returns the original 201 response; same key + different body returns 409.",
            },
          ],
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/CreateOrderRequest" } } } },
          responses: {
            "201": jsonOk("Order placed (also returned for an idempotent replay; see Idempotent-Replayed header)", orderRef),
            "400": jsonError("Validation error / missing Idempotency-Key"),
            "401": jsonError("Missing or invalid JWT"),
            "403": jsonError("Only customers (or admin) may create orders"),
            "404": jsonError("Restaurant or customer not found"),
            "409": jsonError("Idempotency-Key reused with a different body"),
          },
        },
        get: {
          tags: ["Orders"],
          summary: "List orders visible to the caller (own orders for customers, restaurants and riders; all for admin)",
          security: bearer,
          parameters: [
            { name: "status", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer", default: 50, maximum: 200 } },
          ],
          responses: { "200": jsonOk("Orders", { type: "object", properties: { orders: { type: "array", items: orderRef }, count: { type: "integer" } } }) },
        },
      },
      "/api/orders/{id}": {
        get: {
          tags: ["Orders"],
          summary: "Get an order (customer owner, restaurant owner, assigned rider or admin)",
          security: bearer,
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": jsonOk("Order", orderRef),
            "401": jsonError("Unauthorized"),
            "403": jsonError("Not allowed to read this order"),
            "404": jsonError("Order not found"),
          },
        },
      },
      "/api/orders/{id}/status": {
        post: {
          tags: ["Orders"],
          summary: "Advance the order state machine",
          description:
            "Legal transitions: PLACED→ACCEPTED→READY→PICKED_UP→DELIVERED; CANCELLED from PLACED (customer/restaurant/admin), ACCEPTED (restaurant/admin) or READY (admin only). ACCEPTED requires payment_status=SUCCEEDED. ACCEPTED/READY: owning restaurant or admin. PICKED_UP/DELIVERED: assigned rider or admin. READY enqueues an async dispatch job; no rider is chosen inside this request.",
          security: bearer,
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/StatusUpdateRequest" } } } },
          responses: {
            "200": jsonOk("Updated order", orderRef),
            "400": jsonError("Unknown status"),
            "401": jsonError("Unauthorized"),
            "403": jsonError("Role/ownership violation"),
            "404": jsonError("Order not found"),
            "409": jsonError("ILLEGAL_TRANSITION, PAYMENT_REQUIRED, RIDER_NOT_ASSIGNED or CANCELLATION_NOT_ALLOWED"),
          },
        },
      },
      "/api/orders/{id}/cancel": {
        post: {
          tags: ["Orders"],
          summary: "Cancel an order (alias for status=CANCELLED with an optional reason)",
          security: bearer,
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: { required: false, content: { "application/json": { schema: { type: "object", properties: { reason: { type: "string" } } } } } },
          responses: { "200": jsonOk("Cancelled order", orderRef), "403": jsonError("Forbidden"), "409": jsonError("Cancellation not allowed") },
        },
      },
      "/api/orders/{id}/track": {
        get: {
          tags: ["Orders"],
          summary: "Live order tracking over SSE (or WebSocket when Upgrade: websocket)",
          description:
            "SSE stream (`text/event-stream`): the first event is `{type:\"snapshot\", ...}`, followed by unnamed `data:` events with JSON payloads: `status` (status change), `payment_succeeded`, `rider_assigned`, `location` (rider moved; includes updated `eta_seconds`, `rider_location`, `lat`, `lng`, `distance_remaining_km`), `dispatch_update` (offer expired), plus comment heartbeats every 15s. Every payload also embeds the full `order` object. WebSocket: send the same Authorization header (or `?token=`) with `Upgrade: websocket`; the server pushes the same JSON objects (send `ping` to receive `{\"type\":\"pong\"}`). Authorization: customer owner, restaurant owner, assigned rider or admin; `?token=<jwt>` is accepted for EventSource.",
          security: bearer,
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "token", in: "query", required: false, schema: { type: "string" }, description: "JWT alternative to the Authorization header." },
          ],
          responses: {
            "200": {
              description: "SSE stream",
              content: {
                "text/event-stream": {
                  schema: { type: "string" },
                  example: 'data: {"type":"snapshot","order_id":"ord_...","status":"READY","eta_seconds":540,...}\\n\\n',
                },
              },
            },
            "401": jsonError("Unauthorized"),
            "403": jsonError("Forbidden"),
            "404": jsonError("Order not found"),
          },
        },
      },
      "/api/riders/{id}/location": {
        post: {
          tags: ["Riders"],
          summary: "Ingest a rider location ping (rider self or admin)",
          description: "Upserts one row in the indexed location store, recomputes ETA for the rider's active orders, broadcasts `location` events, and queues waiting orders if the rider just came back online. Riders silent for 60s are offline.",
          security: bearer,
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/RiderLocationRequest" } } } },
          responses: {
            "200": jsonOk("Stored ping", { type: "object", properties: { ok: { type: "boolean" }, rider_id: { type: "string" }, online: { type: "boolean" }, last_seen: { type: "string" }, eta_updates: { type: "array", items: { type: "object" } } } }),
            "400": jsonError("Invalid coordinates"),
            "401": jsonError("Unauthorized"),
            "403": jsonError("Rider may only update their own location"),
            "404": jsonError("Rider not found"),
          },
        },
        get: {
          tags: ["Riders"],
          summary: "Rider location and online status",
          security: bearer,
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": jsonOk("Location", { type: "object", properties: { rider_id: { type: "string" }, lat: { type: "number" }, lng: { type: "number" }, online: { type: "boolean" }, last_seen: { type: "string" } } }) },
        },
      },
      "/api/riders/{id}": {
        get: {
          tags: ["Riders"],
          summary: "Rider capacity/online snapshot",
          security: bearer,
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": jsonOk("Rider status", { type: "object", properties: { id: { type: "string" }, capacity: { type: "integer" }, online: { type: "boolean" }, active_orders: { type: "integer" }, pending_offers: { type: "integer" }, available_capacity: { type: "integer" } } }) },
        },
      },
      "/api/riders/{id}/offers": {
        get: {
          tags: ["Riders"],
          summary: "Pending offers for a rider",
          security: bearer,
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": jsonOk("Pending, unexpired offers", { type: "object", required: ["offers"], properties: { offers: { type: "array", items: { $ref: "#/components/schemas/Offer" } } } }),
            "401": jsonError("Unauthorized"),
            "403": jsonError("Rider may only read their own offers"),
          },
        },
      },
      "/api/riders/{id}/offers/{offerId}/accept": {
        post: {
          tags: ["Riders"],
          summary: "Accept an offer atomically",
          description: "Succeeds only if the offer is still PENDING and unexpired, the order is READY and unassigned, and the rider is below capacity. Expired offers return 409 OFFER_EXPIRED and are passed to the next nearest rider asynchronously. Conditional UPDATE … RETURNING plus single-threaded DO transactions prevent double assignment.",
          security: bearer,
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "offerId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": jsonOk("Offer accepted", { type: "object", properties: { ok: { type: "boolean" }, accepted: { type: "boolean" }, offer_id: { type: "string" }, order_id: { type: "string" }, rider_id: { type: "string" }, order: orderRef } }),
            "403": jsonError("Not this rider's offer"),
            "404": jsonError("Offer not found"),
            "409": jsonError("OFFER_EXPIRED, OFFER_ALREADY_ACCEPTED, ORDER_ALREADY_ASSIGNED or RIDER_AT_CAPACITY"),
          },
        },
      },
      "/api/riders/{id}/offers/{offerId}/decline": {
        post: {
          tags: ["Riders"],
          summary: "Decline a pending offer (optional alias: /reject)",
          security: bearer,
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "offerId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: { "200": jsonOk("Declined", { type: "object", properties: { ok: { type: "boolean" }, declined: { type: "boolean" } } }), "409": jsonError("Offer not pending") },
        },
      },
      "/api/riders/{id}/batches/{batchId}/accept": {
        post: {
          tags: ["Riders"],
          summary: "Bonus: atomically accept all pending orders in a 2-order batch",
          security: bearer,
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "batchId", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": jsonOk("Batch accepted", { type: "object", properties: { ok: { type: "boolean" }, batch_id: { type: "string" }, order_ids: { type: "array", items: { type: "string" } }, orders: { type: "array", items: orderRef } } }),
            "404": jsonError("Batch not found"),
            "409": jsonError("BATCH_EXPIRED, BATCH_CONFLICT or RIDER_AT_CAPACITY"),
          },
        },
      },
      "/api/restaurants/{id}": {
        get: {
          tags: ["Orders"],
          summary: "Restaurant coordinates (for ETA/tracking clients)",
          security: bearer,
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": jsonOk("Restaurant", { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, lat: { type: "number" }, lng: { type: "number" } } }) },
        },
      },
      "/api/payments/webhook": {
        post: {
          tags: ["Payments"],
          summary: "Signed mock payment provider webhook",
          description:
            "Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, \"<t>.<raw body>\")>`. Forged, malformed or stale (>300s) signatures → 401. Event ids are persisted: an identical replay → 200 `{duplicate:true}` with no state change; same event id with a different payload → 409. The order becomes `payment_status=SUCCEEDED` only when the signature is valid and the event type, order and amount are well-formed. `data.amount` is recorded as `paid_amount`. Restaurant ACCEPTED is blocked until then.",
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/PaymentWebhookEvent" } } } },
          parameters: [{ name: "X-Signature", in: "header", required: true, schema: { type: "string", example: "t=1798368000,v1=..." } }],
          responses: {
            "200": jsonOk("Processed or idempotent duplicate", { type: "object", properties: { received: { type: "boolean" }, duplicate: { type: "boolean" }, order_id: { type: "string" }, payment_status: { type: "string" } } }),
            "400": jsonError("Invalid payload or unsupported event"),
            "401": jsonError("INVALID_SIGNATURE (forged, malformed or stale)"),
            "404": jsonError("Order not found"),
            "409": jsonError("Event id reused with a different payload, or order cancelled"),
          },
        },
      },
      "/api/support/ask": {
        post: {
          tags: ["Support"],
          summary: "Grounded support agent: where is my order? / why is it late?",
          description:
            "A deterministic tool-calling agent reads the order, rider location, offer history, nearby online riders and delay classifier, returns the full `tool_calls` trace, and answers only from those results. With a bearer token, order_id is optional (latest visible order is used) and ownership is enforced. Without a token, provide order_id (the random order id acts as a capability).",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["question"],
                  properties: {
                    question: { type: "string", example: "where is my order?" },
                    order_id: { type: "string" },
                    intent: { type: "string", enum: ["where_is_my_order", "why_is_it_late"] },
                  },
                },
              },
            },
          },
          responses: {
            "200": jsonOk("Grounded answer with tool trace", { $ref: "#/components/schemas/SupportAnswer" }),
            "400": jsonError("Missing question or order_id"),
            "403": jsonError("Order does not belong to the caller"),
            "404": jsonError("Order not found"),
          },
        },
      },
      "/api/ops/delays": {
        get: {
          tags: ["Ops"],
          summary: "Admin: classify delay reasons for active orders",
          security: bearer,
          parameters: [
            { name: "include_delivered", in: "query", schema: { type: "boolean", default: false } },
            { name: "limit", in: "query", schema: { type: "integer", default: 200, maximum: 500 } },
          ],
          responses: {
            "200": jsonOk("Delay overview", { type: "object", properties: { total_orders: { type: "integer" }, flagged_orders: { type: "integer" }, summary: { type: "object" }, delays: { type: "array", items: { type: "object" } } } }),
            "403": jsonError("Admin only"),
          },
        },
      },
      "/api/ops/delays/classify": {
        post: {
          tags: ["Ops"],
          summary: "Admin: classify delay for an order, orders, or free-text ops note",
          security: bearer,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    order_id: { type: "string" },
                    order_ids: { type: "array", items: { type: "string" } },
                    text: { type: "string", example: "rider stuck in traffic near the bridge" },
                  },
                },
              },
            },
          },
          responses: {
            "200": jsonOk("Classification", { type: "object", properties: { classification: { $ref: "#/components/schemas/DelayClassification" } } }),
            "400": jsonError("Nothing to classify"),
            "403": jsonError("Admin only"),
            "404": jsonError("Order not found"),
          },
        },
      },
      "/api/dispatch/stats": {
        get: {
          tags: ["Ops"],
          summary: "Admin: city, order/offer/queue/rider/tracking counters, feature flags",
          security: bearer,
          responses: { "200": jsonOk("Stats", { type: "object", additionalProperties: true }), "403": jsonError("Admin only"), "429": jsonError("RATE_LIMITED") },
        },
      },
      "/api/surge": {
        get: {
          tags: ["Pricing"],
          summary: "Live surge multiplier for an area (demand / free rider capacity)",
          description: "Demand counts paid, unassigned PLACED/ACCEPTED/READY orders created within the surge window whose restaurant lies inside the radius; supply sums free rider slots (online riders with capacity minus active and pending offers) inside the radius. Optional `total` adds the fee and surge-adjusted rider payout quote. Public pricing endpoint.",
          parameters: [
            { name: "lat", in: "query", schema: { type: "number", minimum: -90, maximum: 90 }, description: "Center latitude; both lat and lng are required together. Defaults to the city center." },
            { name: "lng", in: "query", schema: { type: "number", minimum: -180, maximum: 180 } },
            { name: "radius_km", in: "query", schema: { type: "number", minimum: 0.1, maximum: 50, default: 10 } },
            { name: "total", in: "query", schema: { type: "number", minimum: 0 }, description: "Optional order total for a fee/payout quote." },
          ],
          responses: {
            "200": jsonOk("Surge quote", { type: "object", properties: { zone: { type: "string" }, multiplier: { type: "number" }, level: { type: "string" }, demand_orders: { type: "integer" }, supply_slots: { type: "integer" }, ratio: { type: "number", nullable: true }, fee: { type: "number" }, rider_payout: { type: "number" } } }),
            "400": jsonError("Invalid lat/lng/radius_km/total"),
            "429": jsonError("RATE_LIMITED"),
          },
        },
      },
      "/api/cities/{city}/summary": {
        get: {
          tags: ["Cities"],
          summary: "Aggregate health/counters for one city shard (routed directly to that city's Durable Object)",
          parameters: [{ name: "city", in: "path", required: true, schema: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]{0,31}$" } }],
          responses: {
            "200": jsonOk("City summary", { type: "object", properties: { city_id: { type: "string" }, orders: { type: "object" }, riders: { type: "object" }, offers: { type: "object" }, queue: { type: "object" }, tracking_connections: { type: "object" }, features: { type: "object" } } }),
            "400": jsonError("INVALID_CITY_ID"),
          },
        },
      },
    },
  };
}
