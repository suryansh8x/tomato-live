import type { TomatoCore } from "./core";
import { DEFAULT_NEAR, getConfig } from "./env";
import { ApiError, errorResponse } from "./lib/errors";
import { cityIdFromRequest } from "./lib/city";
import { geohash5 } from "./lib/geo";
import { sha256Hex, timingSafeEqualString } from "./lib/bytes";
import { signJwt, verifyJwt, type Claims, type Role } from "./lib/jwt";
import {
  asObject,
  isRecord,
  readNumber,
  readString,
  type JsonObject,
} from "./lib/validate";
import { acceptBatch, acceptOffer, getRiderStatus, ingestLocation, listOffersForRider } from "./modules/riders";
import { createEvalActors } from "./modules/eval";
import {
  applyStatusUpdate,
  createOrder,
  getOrderRow,
  getRestaurantRow,
  serializeOrder,
} from "./modules/orders";
import { processPaymentWebhook } from "./modules/payments";
import { answerSupportQuestion } from "./modules/support";
import { classifyForOps, listDelayClassifications } from "./modules/ops";
import { expireOffersTx } from "./modules/dispatch";
import { enqueueDispatch } from "./modules/queue";
import { computeSurge, quoteFromBase } from "./modules/surge";
import { consumeRateLimit, rateLimitRule, type RateLimitResult } from "./modules/ratelimit";

interface Ctx {
  core: TomatoCore;
  req: Request;
  url: URL;
  params: Record<string, string>;
}

type Handler = (ctx: Ctx) => Promise<Response> | Response;

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

class Router {
  private routes: Array<{ method: string; regex: RegExp; keys: string[]; handler: Handler }> = [];

  add(method: string, path: string, handler: Handler) {
    const keys: string[] = [];
    const pattern = path.replace(/:([A-Za-z0-9_]+)/g, (_m, key: string) => {
      keys.push(key);
      return "([^/]+)";
    });
    this.routes.push({ method, regex: new RegExp(`^${pattern}/?$`), keys, handler });
  }

  async handle(core: TomatoCore, req: Request): Promise<Response> {
    const url = new URL(req.url);
    const method = req.method.toUpperCase();
    const ip =
      req.headers.get("cf-connecting-ip") ||
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip") ||
      "local";
    let limitClaims: Claims | null = null;
    try {
      const token = bearerToken(req, url);
      if (token) limitClaims = await verifyJwt(token, getConfig(core.env).jwtSecret);
    } catch {
      limitClaims = null;
    }
    const rule = rateLimitRule(method, url.pathname, limitClaims, ip);
    const rate = consumeRateLimit(core, rule, Date.now());
    if (!rate.allowed) return rateLimitedResponse(rate, rule.windowMs);

    let pathMatched = false;
    for (const route of this.routes) {
      const match = route.regex.exec(url.pathname);
      if (!match) continue;
      pathMatched = true;
      if (route.method !== method) continue;
      const params: Record<string, string> = {};
      route.keys.forEach((key, index) => {
        try {
          params[key] = decodeURIComponent(match[index + 1]);
        } catch {
          params[key] = match[index + 1];
        }
      });
      try {
        const response = await route.handler({ core, req, url, params });
        try {
          applyRateHeaders(response.headers, rate);
        } catch {
          /* immutable response headers (e.g. some upgrade responses) */
        }
        return response;
      } catch (err) {
        if (err instanceof ApiError) {
          const response = errorResponse(err);
          try {
            applyRateHeaders(response.headers, rate);
          } catch {
            /* ignore */
          }
          return response;
        }
        throw err;
      }
    }
    if (pathMatched) throw new ApiError(405, "METHOD_NOT_ALLOWED", `${method} is not allowed on ${url.pathname}`);
    throw new ApiError(404, "NOT_FOUND", `No route matches ${method} ${url.pathname}`);
  }
}

function applyRateHeaders(headers: Headers, rate: RateLimitResult): void {
  headers.set("X-RateLimit-Limit", String(rate.limit));
  headers.set("X-RateLimit-Remaining", String(rate.remaining));
  headers.set("X-RateLimit-Reset", String(Math.ceil(rate.resetAt / 1000)));
  headers.set("X-RateLimit-Bucket", rate.bucket);
}

function rateLimitedResponse(rate: RateLimitResult, windowMs: number): Response {
  const retryAfter = Math.max(1, Math.ceil((rate.resetAt - Date.now()) / 1000));
  const res = errorResponse(
    new ApiError(429, "RATE_LIMITED", `Rate limit exceeded for bucket '${rate.bucket}'; retry in ${retryAfter}s`, {
      bucket: rate.bucket,
      limit: rate.limit,
      used: rate.used,
      window_seconds: windowMs / 1000,
      retry_after_seconds: retryAfter,
    }),
  );
  applyRateHeaders(res.headers, rate);
  res.headers.set("Retry-After", String(retryAfter));
  return res;
}

function bearerToken(req: Request, url: URL): string | null {
  const header = req.headers.get("authorization") || req.headers.get("Authorization");
  if (header !== null && header.trim() !== "") {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) throw new ApiError(401, "UNAUTHORIZED", "Authorization header must use the Bearer scheme");
    return match[1].trim();
  }
  const token = url.searchParams.get("token") ?? url.searchParams.get("access_token");
  return token && token.trim() !== "" ? token.trim() : null;
}

async function optionalAuth(core: TomatoCore, req: Request, url: URL): Promise<Claims | null> {
  const token = bearerToken(req, url);
  if (!token) return null;
  return verifyJwt(token, getConfig(core.env).jwtSecret);
}

async function requireAuth(core: TomatoCore, req: Request, url: URL): Promise<Claims> {
  const claims = await optionalAuth(core, req, url);
  if (!claims) throw new ApiError(401, "UNAUTHORIZED", "Missing bearer token. Send Authorization: Bearer <token>");
  return claims;
}

function requireRole(claims: Claims, roles: Role[]): void {
  if (!roles.includes(claims.role)) {
    throw new ApiError(403, "FORBIDDEN", `This endpoint requires role ${roles.join(" or ")}; token role is '${claims.role}'`);
  }
}

function requireSelfOrAdmin(claims: Claims, riderId: string): void {
  if (claims.role === "admin") return;
  if (claims.role !== "rider" || claims.sub !== riderId) {
    throw new ApiError(403, "FORBIDDEN", "Riders may only access their own resources");
  }
}

function canReadOrder(order: { customer_id: string; restaurant_id: string; rider_id: string | null }, claims: Claims): boolean {
  if (claims.role === "admin") return true;
  if (claims.role === "customer") return order.customer_id === claims.sub;
  if (claims.role === "restaurant") return order.restaurant_id === claims.sub;
  if (claims.role === "rider") return order.rider_id === claims.sub;
  return false;
}

async function readJson(req: Request): Promise<JsonObject> {
  let value: unknown;
  try {
    value = await req.json();
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON");
  }
  return asObject(value);
}

async function readOptionalJson(req: Request): Promise<JsonObject> {
  const text = await req.text();
  if (!text.trim()) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON");
  }
  return asObject(value);
}

const router = new Router();

// ---------- Health, auth, eval hooks ----------

router.add("GET", "/api/health", () => jsonResponse({ status: "ok", service: "tomato-live", time: new Date().toISOString() }));

router.add("POST", "/api/auth/login", async ({ core, req }) => {
  const cfg = getConfig(core.env);
  const body = await readJson(req);
  const email = readString(body, ["email", "username"], { required: true, max: 200, field: "email" })!;
  const password = readString(body, ["password"], { required: true, max: 500, field: "password" })!;
  const emailOk = email.toLowerCase() === cfg.adminEmail.toLowerCase();
  const passwordOk = timingSafeEqualString(password, cfg.adminPassword);
  if (!emailOk || !passwordOk) throw new ApiError(401, "INVALID_CREDENTIALS", "Invalid email or password");
  const token = await signJwt({ sub: "admin", role: "admin", name: "Tomato Admin", typ: "admin" }, cfg.jwtSecret, 24 * 60 * 60);
  return jsonResponse({ token, token_type: "Bearer", role: "admin", id: "admin", expires_in: 86400 });
});

router.add("POST", "/api/eval/actors", async ({ core, req }) => {
  const body = await readJson(req);
  const result = await createEvalActors(core, body);
  return jsonResponse(result, 200);
});

router.add("POST", "/api/eval/reset", async ({ core }) => {
  if (!getConfig(core.env).enableEval) throw new ApiError(404, "EVAL_DISABLED", "Eval hooks are disabled on this deployment");
  core.resetAll();
  return jsonResponse({ ok: true, reset: true });
});

// ---------- Public pricing / surge ----------

router.add("GET", "/api/surge", async ({ core, url }) => {
  const cfg = getConfig(core.env);
  const now = Date.now();
  const latRaw = url.searchParams.get("lat");
  const lngRaw = url.searchParams.get("lng");
  let center = { ...DEFAULT_NEAR };
  if (latRaw !== null || lngRaw !== null) {
    const lat = latRaw === null ? NaN : Number(latRaw);
    const lng = lngRaw === null ? NaN : Number(lngRaw);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw new ApiError(400, "VALIDATION_ERROR", "lat and lng query parameters must both be valid coordinates", {
        field: "lat,lng",
      });
    }
    center = { lat, lng };
  }
  let radius = cfg.dispatchRadiusKm;
  const radiusRaw = url.searchParams.get("radius_km");
  if (radiusRaw !== null) {
    const value = Number(radiusRaw);
    if (!Number.isFinite(value) || value < 0.1 || value > 50) {
      throw new ApiError(400, "VALIDATION_ERROR", "radius_km must be between 0.1 and 50", { field: "radius_km" });
    }
    radius = value;
  }
  const base = computeSurge(core, center, radius, now);
  const body: Record<string, unknown> = {
    zone: geohash5(center.lat, center.lng),
    center,
    ...base,
    computed_at: new Date(now).toISOString(),
  };
  const totalRaw = url.searchParams.get("total");
  if (totalRaw !== null) {
    const total = Number(totalRaw);
    if (!Number.isFinite(total) || total < 0 || total > 10_000_000) {
      throw new ApiError(400, "VALIDATION_ERROR", "total must be a non-negative number", { field: "total" });
    }
    const quote = quoteFromBase(base, total);
    Object.assign(body, {
      total: quote.total,
      fee: quote.fee,
      total_with_surge: quote.total_with_surge,
      base_rider_payout: quote.base_rider_payout,
      rider_payout: quote.rider_payout,
      surge_bonus: quote.surge_bonus,
      priority: quote.priority,
    });
  }
  return jsonResponse(body, 200);
});

// ---------- City shard summary ----------

router.add("GET", "/api/city/summary", async ({ core, req }) => {
  const cfg = getConfig(core.env);
  const now = Date.now();
  const counts = (table: string, where = "1=1", bindings: unknown[] = []) =>
    core.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...bindings)?.n ?? 0;
  return jsonResponse(
    {
      city_id: cityIdFromRequest(req, cfg.cityId),
      generated_at: new Date(now).toISOString(),
      orders: {
        total: counts("orders"),
        ready_waiting: counts("orders", "status = 'READY' AND rider_id IS NULL"),
        active: counts("orders", "status IN ('ACCEPTED', 'READY', 'PICKED_UP')"),
      },
      riders: {
        total: counts("riders"),
        online: counts("rider_locations", "last_seen >= ?", [now - cfg.riderOfflineMs]),
      },
      offers: {
        pending: counts("offers", "status = 'PENDING' AND expires_at > ?", [now]),
        accepted: counts("offers", "status = 'ACCEPTED'"),
      },
      queue: {
        pending_jobs: counts("jobs"),
        due_jobs: counts("jobs", "available_at <= ?", [now]),
      },
      tracking_connections: core.hub.stats(),
      features: { surge_enabled: cfg.enableSurge, rate_limit_enabled: cfg.rateLimitEnabled },
    },
    200,
  );
});

// ---------- Orders ----------

router.add("POST", "/api/orders", async ({ core, req, url }) => {
  const claims = await requireAuth(core, req, url);
  requireRole(claims, ["customer", "admin"]);
  const rawKey = req.headers.get("idempotency-key") ?? req.headers.get("x-idempotency-key");
  if (rawKey === null || rawKey.trim() === "") {
    throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header is required for order creation");
  }
  const key = rawKey.trim();
  if (key.length > 200) throw new ApiError(400, "VALIDATION_ERROR", "Idempotency-Key must be at most 200 characters", { field: "Idempotency-Key" });
  const rawText = await req.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON");
  }
  const body = asObject(parsed);
  const rawHash = await sha256Hex(rawText);
  const result = createOrder(core, claims, body, key, rawHash);
  return jsonResponse(result.body, result.status, { "Idempotent-Replayed": result.replayed ? "true" : "false" });
});

router.add("GET", "/api/orders", async ({ core, req, url }) => {
  const claims = await requireAuth(core, req, url);
  const limitRaw = url.searchParams.get("limit");
  const limit = Math.min(200, Math.max(1, Number(limitRaw || 50) || 50));
  const statusFilter = url.searchParams.get("status");
  let where = "1=1";
  const bindings: unknown[] = [];
  if (claims.role === "customer") {
    where += " AND customer_id = ?";
    bindings.push(claims.sub);
  } else if (claims.role === "restaurant") {
    where += " AND restaurant_id = ?";
    bindings.push(claims.sub);
  } else if (claims.role === "rider") {
    where += " AND rider_id = ?";
    bindings.push(claims.sub);
  }
  if (statusFilter) {
    where += " AND status = ?";
    bindings.push(statusFilter.toUpperCase());
  }
  const rows = core.all<import("./types").OrderRow>(
    `SELECT * FROM orders WHERE ${where} ORDER BY created_at DESC LIMIT ?`,
    ...bindings,
    limit,
  );
  const now = Date.now();
  return jsonResponse({ orders: rows.map((row) => serializeOrder(core, row, now)), count: rows.length });
});

router.add("GET", "/api/orders/:id", async ({ core, req, url, params }) => {
  const claims = await requireAuth(core, req, url);
  const order = getOrderRow(core, params.id);
  if (!order) throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${params.id}' was not found`);
  if (!canReadOrder(order, claims)) throw new ApiError(403, "FORBIDDEN", "You do not have access to this order");
  return jsonResponse(serializeOrder(core, order));
});

router.add("GET", "/api/orders/:id/track", async ({ core, req, url, params }) => {
  const claims = await requireAuth(core, req, url);
  const order = getOrderRow(core, params.id);
  if (!order) throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${params.id}' was not found`);
  if (!canReadOrder(order, claims)) throw new ApiError(403, "FORBIDDEN", "You do not have access to this order");
  if ((req.headers.get("upgrade") || "").toLowerCase() === "websocket") {
    return core.openWebSocket(order, claims.sub);
  }
  return core.openSse(req, order, claims.sub);
});

router.add("POST", "/api/orders/:id/status", async ({ core, req, url, params }) => {
  const claims = await requireAuth(core, req, url);
  const body = await readJson(req);
  const status = readString(body, ["status", "order_status", "orderStatus"], { required: true, max: 40, field: "status" })!;
  const reason = readString(body, ["reason", "cancel_reason", "cancelReason"], { max: 500, field: "reason" });
  const result = await applyStatusUpdate(core, params.id, { sub: claims.sub, role: claims.role }, status, reason ?? null);
  return jsonResponse(result.body, 200);
});

router.add("POST", "/api/orders/:id/cancel", async ({ core, req, url, params }) => {
  const claims = await requireAuth(core, req, url);
  const body = await readOptionalJson(req);
  const reason = readString(body, ["reason", "cancel_reason", "cancelReason"], { max: 500, field: "reason" });
  const result = await applyStatusUpdate(core, params.id, { sub: claims.sub, role: claims.role }, "CANCELLED", reason ?? null);
  return jsonResponse(result.body, 200);
});

// ---------- Riders and locations ----------

router.add("POST", "/api/riders/:id/location", async ({ core, req, url, params }) => {
  const claims = await requireAuth(core, req, url);
  requireSelfOrAdmin(claims, params.id);
  const body = await readJson(req);
  const source = isRecord(body.location) ? body.location : isRecord(body.coords) ? body.coords : body;
  if (source.lat === undefined && source.latitude !== undefined) source.lat = source.latitude;
  if (source.lng === undefined && (source.lon !== undefined || source.longitude !== undefined)) source.lng = source.lon ?? source.longitude;
  const lat = readNumber(source, ["lat"], { required: true, min: -90, max: 90, field: "lat" })!;
  const lng = readNumber(source, ["lng"], { required: true, min: -180, max: 180, field: "lng" })!;
  const result = await ingestLocation(core, params.id, lat, lng);
  return jsonResponse(result.body, 200);
});

router.add("GET", "/api/riders/:id/offers", async ({ core, req, url, params }) => {
  const claims = await requireAuth(core, req, url);
  requireSelfOrAdmin(claims, params.id);
  const result = await listOffersForRider(core, params.id);
  return jsonResponse(result, 200);
});

router.add("POST", "/api/riders/:id/offers/:offerId/accept", async ({ core, req, url, params }) => {
  const claims = await requireAuth(core, req, url);
  requireRole(claims, ["rider"]);
  if (claims.sub !== params.id) throw new ApiError(403, "FORBIDDEN", "Riders may only accept their own offers");
  await readOptionalJson(req);
  const result = await acceptOffer(core, params.id, params.offerId);
  return jsonResponse(result.body, 200);
});

async function declineOffer(core: TomatoCore, riderId: string, offerId: string): Promise<Response> {
  const now = Date.now();
  const offer = core.first<import("./types").OfferRow>(`SELECT * FROM offers WHERE id = ?`, offerId);
  if (!offer || offer.rider_id !== riderId) throw new ApiError(404, "OFFER_NOT_FOUND", `Offer '${offerId}' was not found for rider '${riderId}'`);
  if (offer.status !== "PENDING" || offer.expires_at <= now) {
    throw new ApiError(409, "OFFER_NOT_PENDING", `Offer is no longer pending (status: ${offer.status})`);
  }
  core.tx(() => {
    core.exec(`UPDATE offers SET status = 'DECLINED', responded_at = ? WHERE id = ? AND status = 'PENDING'`, now, offerId);
    const order = getOrderRow(core, offer.order_id);
    if (order && order.status === "READY" && !order.rider_id) enqueueDispatch(core, order.id, now, 0, now);
  });
  await core.scheduleNextAlarm();
  return jsonResponse({ ok: true, declined: true, offer_id: offerId, order_id: offer.order_id }, 200);
}

router.add("POST", "/api/riders/:id/offers/:offerId/decline", async ({ core, req, url, params }) => {
  const claims = await requireAuth(core, req, url);
  requireRole(claims, ["rider"]);
  if (claims.sub !== params.id) throw new ApiError(403, "FORBIDDEN", "Riders may only decline their own offers");
  return declineOffer(core, params.id, params.offerId);
});

router.add("POST", "/api/riders/:id/offers/:offerId/reject", async ({ core, req, url, params }) => {
  const claims = await requireAuth(core, req, url);
  requireRole(claims, ["rider"]);
  if (claims.sub !== params.id) throw new ApiError(403, "FORBIDDEN", "Riders may only reject their own offers");
  return declineOffer(core, params.id, params.offerId);
});

router.add("POST", "/api/riders/:id/batches/:batchId/accept", async ({ core, req, url, params }) => {
  const claims = await requireAuth(core, req, url);
  requireRole(claims, ["rider"]);
  if (claims.sub !== params.id) throw new ApiError(403, "FORBIDDEN", "Riders may only accept their own batches");
  await readOptionalJson(req);
  const result = await acceptBatch(core, params.id, params.batchId);
  return jsonResponse(result, 200);
});

router.add("GET", "/api/riders/:id", async ({ core, req, url, params }) => {
  const claims = await requireAuth(core, req, url);
  requireSelfOrAdmin(claims, params.id);
  return jsonResponse(getRiderStatus(core, params.id), 200);
});

router.add("GET", "/api/riders/:id/location", async ({ core, req, url, params }) => {
  const claims = await requireAuth(core, req, url);
  requireSelfOrAdmin(claims, params.id);
  const status = getRiderStatus(core, params.id);
  return jsonResponse(
    {
      rider_id: params.id,
      ...(status.location as object),
      online: status.online,
      last_seen: status.last_seen,
      offline_after_seconds: status.offline_after_seconds,
    },
    200,
  );
});

// ---------- Restaurants ----------

router.add("GET", "/api/restaurants/:id", async ({ core, req, url, params }) => {
  await requireAuth(core, req, url);
  const row = getRestaurantRow(core, params.id);
  if (!row) throw new ApiError(404, "RESTAURANT_NOT_FOUND", `Restaurant '${params.id}' was not found`);
  return jsonResponse({ id: row.id, name: row.name, lat: row.lat, lng: row.lng, location: { lat: row.lat, lng: row.lng } }, 200);
});

// ---------- Payments ----------

router.add("POST", "/api/payments/webhook", async ({ core, req }) => {
  const rawBody = await req.text();
  const signature = req.headers.get("x-signature") ?? req.headers.get("X-Signature");
  const result = await processPaymentWebhook(core, rawBody, signature);
  return jsonResponse(result.body, result.status);
});

// ---------- AI support ----------

router.add("POST", "/api/support/ask", async ({ core, req, url }) => {
  const claims = await optionalAuth(core, req, url);
  const body = await readJson(req);
  const question = readString(body, ["question", "query", "message", "q", "text", "prompt"], {
    required: true,
    min: 1,
    max: 1000,
    field: "question",
  })!;
  const orderId = readString(body, ["order_id", "orderId", "order"], { max: 100 });
  const explicitIntent = readString(body, ["intent", "mode"], { max: 50 });

  let order = null;
  if (orderId) {
    order = getOrderRow(core, orderId);
    if (!order) throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${orderId}' was not found`);
    if (claims) {
      if (!canReadOrder(order, claims)) throw new ApiError(403, "FORBIDDEN", "You do not have access to this order");
    }
  } else {
    if (!claims) throw new ApiError(400, "ORDER_REQUIRED", "order_id is required when no bearer token is supplied");
    if (claims.role === "customer") {
      order = core.first<import("./types").OrderRow>(
        `SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT 1`,
        claims.sub,
      );
    } else if (claims.role === "restaurant") {
      order = core.first<import("./types").OrderRow>(
        `SELECT * FROM orders WHERE restaurant_id = ? ORDER BY created_at DESC LIMIT 1`,
        claims.sub,
      );
    } else if (claims.role === "rider") {
      order = core.first<import("./types").OrderRow>(
        `SELECT * FROM orders WHERE rider_id = ? ORDER BY created_at DESC LIMIT 1`,
        claims.sub,
      );
    } else {
      throw new ApiError(400, "ORDER_REQUIRED", "Admin support calls must include order_id");
    }
    if (!order) throw new ApiError(404, "ORDER_NOT_FOUND", "No order was found for this account");
  }

  const result = answerSupportQuestion(core, order, question, explicitIntent);
  return jsonResponse(result, 200);
});

// ---------- Ops delay classification ----------

router.add("GET", "/api/ops/delays", async ({ core, req, url }) => {
  const claims = await requireAuth(core, req, url);
  requireRole(claims, ["admin"]);
  const includeDelivered = ["1", "true", "yes"].includes((url.searchParams.get("include_delivered") || "").toLowerCase());
  const limitRaw = Number(url.searchParams.get("limit") || 200);
  const limit = Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : 200;
  return jsonResponse(listDelayClassifications(core, { includeDelivered, limit }), 200);
});

router.add("POST", "/api/ops/delays/classify", async ({ core, req, url }) => {
  const claims = await requireAuth(core, req, url);
  requireRole(claims, ["admin"]);
  const body = await readJson(req);
  return jsonResponse(classifyForOps(core, body), 200);
});

// ---------- Dispatch introspection (admin) ----------

router.add("GET", "/api/dispatch/stats", async ({ core, req, url }) => {
  const claims = await requireAuth(core, req, url);
  requireRole(claims, ["admin"]);
  const now = Date.now();
  const expired = core.tx(() => expireOffersTx(core, now));
  if (expired.length > 0) await core.scheduleNextAlarm();
  const counts = (table: string, where = "1=1", bindings: unknown[] = []) =>
    core.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...bindings)?.n ?? 0;
  const cfg = getConfig(core.env);
  return jsonResponse(
    {
      city_id: cityIdFromRequest(req, cfg.cityId),
      generated_at: new Date(now).toISOString(),
      features: {
        surge: { enabled: cfg.enableSurge, max_multiplier: cfg.surgeMaxMultiplier, window_seconds: cfg.surgeWindowSeconds, radius_km: cfg.dispatchRadiusKm },
        rate_limit: { enabled: cfg.rateLimitEnabled },
      },
      orders: {
        total: counts("orders"),
        by_status: Object.fromEntries(
          ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"].map((s) => [
            s,
            counts("orders", "status = ?", [s]),
          ]),
        ),
      },
      offers: {
        pending: counts("offers", "status = 'PENDING' AND expires_at > ?", [now]),
        accepted: counts("offers", "status = 'ACCEPTED'"),
        expired: counts("offers", "status = 'EXPIRED'"),
        declined: counts("offers", "status = 'DECLINED'"),
      },
      queue: {
        pending_jobs: counts("jobs"),
        due_jobs: counts("jobs", "available_at <= ?", [now]),
      },
      riders: {
        total: counts("riders"),
        online: counts("rider_locations", "last_seen >= ?", [now - cfg.riderOfflineMs]),
      },
      tracking_connections: core.hub.stats(),
    },
    200,
  );
});

export async function handleApi(core: TomatoCore, request: Request): Promise<Response> {
  try {
    return await router.handle(core, request);
  } catch (err) {
    if (err instanceof ApiError) return errorResponse(err);
    console.error("Unhandled API error", err);
    return errorResponse(new ApiError(500, "INTERNAL_ERROR", "An unexpected error occurred"));
  }
}

