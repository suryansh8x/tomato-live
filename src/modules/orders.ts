import type { TomatoCore } from "../core";
import { classifyDelay, type DelayClassification, type DelayInput } from "../domain/delay";
import { decideStatusUpdate, isOrderStatus, type OrderStatus, type StatusActor } from "../domain/state";
import { getConfig } from "../env";
import { estimateEta, haversineKm, type LatLng } from "../lib/geo";
import { newId } from "../lib/ids";
import type { Claims } from "../lib/jwt";
import { ApiError } from "../lib/errors";
import {
  firstDefined,
  isRecord,
  readLatLngObject,
  readNumber,
  readString,
  type JsonObject,
} from "../lib/validate";
import { enqueueReadyDispatch, enqueueWaitingOrders, removeJobsForOrder } from "./queue";
import { baseRiderPayout, surgeQuote } from "./surge";
import type { CustomerRow, OfferRow, OrderRow, RestaurantRow, RiderLocationRow, RiderRow } from "../types";

export type Json = Record<string, any>;

export function iso(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

export function getOrderRow(core: TomatoCore, id: string): OrderRow | null {
  return core.first<OrderRow>(`SELECT * FROM orders WHERE id = ?`, id);
}

export function getRestaurantRow(core: TomatoCore, id: string): RestaurantRow | null {
  return core.first<RestaurantRow>(`SELECT * FROM restaurants WHERE id = ?`, id);
}

export function getCustomerRow(core: TomatoCore, id: string): CustomerRow | null {
  return core.first<CustomerRow>(`SELECT * FROM customers WHERE id = ?`, id);
}

export function getRiderRow(core: TomatoCore, id: string): RiderRow | null {
  return core.first<RiderRow>(`SELECT * FROM riders WHERE id = ?`, id);
}

export function getRiderLocationRow(core: TomatoCore, riderId: string): RiderLocationRow | null {
  return core.first<RiderLocationRow>(`SELECT * FROM rider_locations WHERE rider_id = ?`, riderId);
}

export function getOfferRow(core: TomatoCore, offerId: string): OfferRow | null {
  return core.first<OfferRow>(`SELECT * FROM offers WHERE id = ?`, offerId);
}

export function isRiderOnline(lastSeen: number | null | undefined, now: number, offlineMs: number): boolean {
  return lastSeen !== null && lastSeen !== undefined && now - lastSeen <= offlineMs;
}

export function remainingEtaSeconds(order: OrderRow, now = Date.now()): number | null {
  if (order.status === "CANCELLED" || order.eta_seconds === null) return null;
  if (order.status === "DELIVERED") return 0;
  const anchor = order.eta_updated_at ?? order.updated_at;
  return Math.max(0, Math.round((anchor + order.eta_seconds * 1000 - now) / 1000));
}

export interface EtaOptions {
  status?: string;
  acceptedAt?: number | null;
  riderId?: string | null;
  riderLocation?: LatLng | null;
}

export function computeOrderEta(core: TomatoCore, order: OrderRow, now: number, options: EtaOptions = {}) {
  const cfg = getConfig(core.env);
  const restaurant = getRestaurantRow(core, order.restaurant_id) || { lat: order.delivery_lat, lng: order.delivery_lng };
  const status = options.status ?? order.status;
  const riderId = options.riderId !== undefined ? options.riderId : order.rider_id;
  let riderLocation: LatLng | null = null;
  if (status === "READY" || status === "PICKED_UP") {
    if (options.riderLocation !== undefined) riderLocation = options.riderLocation;
    else if (riderId) {
      const loc = getRiderLocationRow(core, riderId);
      riderLocation = loc ? { lat: loc.lat, lng: loc.lng } : null;
    }
  }
  const result = estimateEta({
    status,
    acceptedAt: options.acceptedAt !== undefined ? options.acceptedAt : order.accepted_at,
    riderLocation,
    restaurant: { lat: restaurant.lat, lng: restaurant.lng },
    destination: { lat: order.delivery_lat, lng: order.delivery_lng },
    now,
    speedMps: cfg.riderSpeedMps,
    prepSeconds: order.estimated_prep_seconds ?? cfg.prepSeconds,
  });
  return { ...result, etaUpdatedAt: now };
}

export function serializeOrder(core: TomatoCore, order: OrderRow, now = Date.now()): Json {
  const cfg = getConfig(core.env);
  let items: unknown[] = [];
  try {
    const parsed = JSON.parse(order.items_json);
    if (Array.isArray(parsed)) items = parsed;
  } catch {
    items = [];
  }

  const restaurant = getRestaurantRow(core, order.restaurant_id);
  let rider: Json | null = null;
  let riderLocation: Json | null = null;
  let riderLat: number | null = null;
  let riderLng: number | null = null;
  if (order.rider_id) {
    const riderRow = getRiderRow(core, order.rider_id);
    const loc = getRiderLocationRow(core, order.rider_id);
    const online = isRiderOnline(loc?.last_seen, now, cfg.riderOfflineMs);
    rider = { id: order.rider_id, name: riderRow?.name ?? null, capacity: riderRow?.capacity ?? null, online };
    if (loc) {
      riderLat = loc.lat;
      riderLng = loc.lng;
      riderLocation = { lat: loc.lat, lng: loc.lng, last_seen: iso(loc.last_seen), last_seen_ms: loc.last_seen, online };
    }
  }

  const etaSeconds = remainingEtaSeconds(order, now);
  let etaAt: string | null = null;
  if (etaSeconds !== null) {
    if (order.status === "DELIVERED") etaAt = iso(order.delivered_at ?? now);
    else if (order.eta_seconds !== null) etaAt = iso((order.eta_updated_at ?? order.updated_at) + order.eta_seconds * 1000);
  }

  const surgeMultiplier = order.surge_multiplier ?? 1;
  const surgeFee = order.surge_fee ?? 0;
  const basePayout = baseRiderPayout(order.total);
  const riderPayout = order.rider_payout && order.rider_payout > 0 ? order.rider_payout : basePayout;
  const surge = {
    multiplier: surgeMultiplier,
    level: order.surge_level ?? "NORMAL",
    fee: surgeFee,
    total_with_surge: roundMoney(order.total + surgeFee),
    base_rider_payout: basePayout,
    rider_payout: riderPayout,
    surge_bonus: roundMoney(riderPayout - basePayout),
    supply_slots: order.surge_supply ?? 0,
    demand_orders: order.surge_demand ?? 0,
  };

  return {
    id: order.id,
    status: order.status,
    total: order.total,
    surge_multiplier: surgeMultiplier,
    surge_level: surge.level,
    surge_fee: surgeFee,
    total_with_surge: surge.total_with_surge,
    rider_payout: riderPayout,
    surge,
    currency: order.currency,
    payment_status: order.payment_status,
    paid: order.payment_status === "SUCCEEDED",
    paid_amount: order.paid_amount,
    payment_id: order.payment_id,
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    restaurant: restaurant
      ? { id: restaurant.id, name: restaurant.name, lat: restaurant.lat, lng: restaurant.lng }
      : { id: order.restaurant_id, name: null, lat: null, lng: null },
    rider_id: order.rider_id,
    rider,
    rider_location: riderLocation,
    rider_lat: riderLat,
    rider_lng: riderLng,
    batch_id: order.batch_id,
    batch_size: order.batch_size,
    route_sequence: order.route_sequence,
    batch:
      order.batch_id !== null
        ? { id: order.batch_id, size: order.batch_size ?? 1, route_sequence: order.route_sequence ?? 1 }
        : null,
    items,
    delivery: { lat: order.delivery_lat, lng: order.delivery_lng },
    eta_seconds: etaSeconds,
    eta_minutes: etaSeconds === null ? null : Math.round((etaSeconds / 60) * 10) / 10,
    eta_at: etaAt,
    distance_remaining_km: order.distance_remaining_km,
    estimated_prep_seconds: order.estimated_prep_seconds,
    promised_at: iso(order.promised_at),
    created_at: iso(order.created_at),
    updated_at: iso(order.updated_at),
    accepted_at: iso(order.accepted_at),
    ready_at: iso(order.ready_at),
    assigned_at: iso(order.assigned_at),
    picked_up_at: iso(order.picked_up_at),
    delivered_at: iso(order.delivered_at),
    cancelled_at: iso(order.cancelled_at),
    cancel_reason: order.cancel_reason,
  };
}

export function buildTrackingEvent(core: TomatoCore, order: OrderRow, type: string, extra: Json = {}, now = Date.now()): Json {
  const serialized = serializeOrder(core, order, now);
  return {
    type,
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    rider_id: order.rider_id,
    total: order.total,
    eta_seconds: serialized.eta_seconds,
    eta_minutes: serialized.eta_minutes,
    eta_at: serialized.eta_at,
    distance_remaining_km: serialized.distance_remaining_km,
    rider_location: serialized.rider_location,
    lat: serialized.rider_lat,
    lng: serialized.rider_lng,
    timestamp: new Date(now).toISOString(),
    order: serialized,
    ...extra,
  };
}

export function delayInputForOrder(core: TomatoCore, order: OrderRow, now = Date.now()): DelayInput {
  const cfg = getConfig(core.env);
  const offers = core.all<OfferRow>(`SELECT * FROM offers WHERE order_id = ? ORDER BY created_at ASC`, order.id);
  const loc = order.rider_id ? getRiderLocationRow(core, order.rider_id) : null;
  const restaurant = getRestaurantRow(core, order.restaurant_id);
  const pending = offers.find((o) => o.status === "PENDING" && o.expires_at > now);
  const expiredCount = offers.filter((o) => o.status === "EXPIRED").length;

  let onlineInRadius: number | null = null;
  if (order.status === "READY" && !order.rider_id && restaurant) {
    onlineInRadius = countOnlineRidersInRadius(core, { lat: restaurant.lat, lng: restaurant.lng }, cfg.dispatchRadiusKm, now);
  }

  return {
    status: order.status as OrderStatus,
    payment_status: order.payment_status,
    created_at: order.created_at,
    accepted_at: order.accepted_at,
    ready_at: order.ready_at,
    assigned_at: order.assigned_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    promised_at: order.promised_at,
    eta_seconds: remainingEtaSeconds(order, now),
    rider_id: order.rider_id,
    rider_last_seen: loc?.last_seen ?? null,
    offer_count: offers.length,
    pending_offer_expires_at: pending?.expires_at ?? null,
    expired_offer_count: expiredCount,
    online_riders_in_radius: onlineInRadius,
    radius_km: cfg.dispatchRadiusKm,
    now,
    prep_seconds: order.estimated_prep_seconds ?? cfg.prepSeconds,
    accept_sla_seconds: cfg.acceptSlaSeconds,
    dispatch_grace_seconds: cfg.dispatchGraceSeconds,
    rider_offline_ms: cfg.riderOfflineMs,
    offer_timeout_ms: cfg.offerTimeoutMs,
  };
}

/** Online riders within radius regardless of capacity (used by delay classification). */
export function countOnlineRidersInRadius(core: TomatoCore, center: LatLng, radiusKm: number, now: number): number {
  const cfg = getConfig(core.env);
  const rows = core.all<{ lat: number; lng: number; last_seen: number }>(
    `SELECT lat, lng, last_seen FROM rider_locations WHERE last_seen >= ?`,
    now - cfg.riderOfflineMs,
  );
  let count = 0;
  for (const r of rows) {
    const d = haversineKm(center, { lat: r.lat, lng: r.lng });
    if (d <= radiusKm) count++;
  }
  return count;
}


export function classifyOrderDelay(core: TomatoCore, order: OrderRow, now = Date.now()): DelayClassification {
  return classifyDelay(delayInputForOrder(core, order, now));
}

export interface NormalizedItems {
  items: unknown[];
  computedTotal: number | null;
}

export function normalizeOrderItems(raw: unknown): NormalizedItems {
  if (raw === undefined || raw === null) return { items: [], computedTotal: null };
  if (!Array.isArray(raw)) throw new ApiError(400, "VALIDATION_ERROR", "items must be an array", { field: "items" });
  if (raw.length > 100) throw new ApiError(400, "VALIDATION_ERROR", "items may contain at most 100 entries", { field: "items" });
  let sum = 0;
  let allPriced = raw.length > 0;
  const items: unknown[] = [];
  raw.forEach((entry, index) => {
    if (typeof entry === "string") {
      items.push({ name: entry.slice(0, 200), qty: 1 });
      allPriced = false;
      return;
    }
    if (!isRecord(entry)) {
      throw new ApiError(400, "VALIDATION_ERROR", `items[${index}] must be an object or string`, { field: `items[${index}]` });
    }
    const qtyRaw = firstDefined(entry, ["qty", "quantity", "count"]);
    let qty = 1;
    if (qtyRaw !== undefined) {
      if (typeof qtyRaw !== "number" || !Number.isFinite(qtyRaw) || qtyRaw <= 0 || qtyRaw > 1000) {
        throw new ApiError(400, "VALIDATION_ERROR", `items[${index}].qty must be a number between 0 and 1000`, { field: `items[${index}].qty` });
      }
      qty = qtyRaw;
    }
    const priceRaw = firstDefined(entry, ["price", "unit_price", "unitPrice"]);
    const centsRaw = firstDefined(entry, ["price_cents", "unit_price_cents", "unitPriceCents"]);
    let price: number | undefined;
    if (priceRaw !== undefined) {
      if (typeof priceRaw !== "number" || !Number.isFinite(priceRaw) || priceRaw < 0 || priceRaw > 1_000_000) {
        throw new ApiError(400, "VALIDATION_ERROR", `items[${index}].price must be a non-negative number`, { field: `items[${index}].price` });
      }
      price = priceRaw;
    } else if (centsRaw !== undefined) {
      if (typeof centsRaw !== "number" || !Number.isFinite(centsRaw) || centsRaw < 0 || centsRaw > 100_000_000) {
        throw new ApiError(400, "VALIDATION_ERROR", `items[${index}].price_cents must be a non-negative number`, { field: `items[${index}].price_cents` });
      }
      price = centsRaw / 100;
    }
    const nameRaw = firstDefined(entry, ["name", "title", "id", "menu_item_id", "menuItemId"]);
    const name = typeof nameRaw === "string" ? nameRaw.slice(0, 200) : `Item ${index + 1}`;
    const normalized: JsonObject = { ...entry, name, qty };
    if (price !== undefined) normalized.price = price;
    items.push(normalized);
    if (price === undefined) allPriced = false;
    else sum += price * qty;
  });
  return { items, computedTotal: allPriced ? roundMoney(sum) : null };
}

export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function extractDestination(body: JsonObject, customer: CustomerRow): LatLng {
  for (const key of [
    "delivery",
    "dropoff",
    "destination",
    "delivery_location",
    "dropoff_location",
    "destination_location",
    "delivery_address",
    "shipping_address",
    "address",
  ]) {
    if (isRecord(body[key])) return readLatLngObject(body[key], key, true)!;
  }
  const pairs: Array<[string, string]> = [
    ["delivery_lat", "delivery_lng"],
    ["deliveryLat", "deliveryLng"],
    ["delivery_latitude", "delivery_longitude"],
    ["dropoff_lat", "dropoff_lng"],
    ["dropoffLat", "dropoffLng"],
    ["dropoff_latitude", "dropoff_longitude"],
    ["customer_lat", "customer_lng"],
    ["customerLat", "customerLng"],
    ["lat", "lng"],
  ];
  for (const [latKey, lngKey] of pairs) {
    if (body[latKey] !== undefined || body[lngKey] !== undefined) {
      const lat = readNumber(body, [latKey], { required: true, min: -90, max: 90, field: latKey })!;
      const lng = readNumber(body, [lngKey], { required: true, min: -180, max: 180, field: lngKey })!;
      return { lat, lng };
    }
  }
  return { lat: customer.lat, lng: customer.lng };
}

function extractPromisedAt(body: JsonObject, now: number, defaultSeconds: number): number {
  const raw = firstDefined(body, ["promised_at", "promisedAt", "delivery_deadline", "deliveryDeadline"]);
  if (raw !== undefined) {
    let ms: number;
    if (typeof raw === "number" && Number.isFinite(raw)) ms = raw < 1e12 ? raw * 1000 : raw;
    else if (typeof raw === "string") ms = Date.parse(raw);
    else ms = NaN;
    if (!Number.isFinite(ms)) throw new ApiError(400, "VALIDATION_ERROR", "promised_at must be an ISO timestamp or epoch time", { field: "promised_at" });
    if (ms <= now) throw new ApiError(400, "VALIDATION_ERROR", "promised_at must be in the future", { field: "promised_at" });
    if (ms > now + 7 * 24 * 3600 * 1000) throw new ApiError(400, "VALIDATION_ERROR", "promised_at is too far in the future", { field: "promised_at" });
    return Math.round(ms);
  }
  const sla = firstDefined(body, ["sla_seconds", "slaSeconds", "delivery_window_seconds"]);
  if (sla !== undefined) {
    if (typeof sla !== "number" || !Number.isFinite(sla) || sla < 1 || sla > 7 * 24 * 3600) {
      throw new ApiError(400, "VALIDATION_ERROR", "sla_seconds must be between 1 and 604800", { field: "sla_seconds" });
    }
    return now + Math.round(sla * 1000);
  }
  return now + defaultSeconds * 1000;
}

export interface CreateOrderResult {
  status: number;
  body: Json;
  replayed: boolean;
}

export function createOrder(
  core: TomatoCore,
  claims: Claims,
  body: JsonObject,
  idempotencyKey: string,
  requestHash: string,
): CreateOrderResult {
  const cfg = getConfig(core.env);
  const now = Date.now();

  let customerId: string;
  if (claims.role === "admin") {
    const requested = readString(body, ["customer_id", "customerId"], { max: 100 });
    if (requested) customerId = requested;
    else {
      const first = core.first<{ id: string }>(`SELECT id FROM customers ORDER BY created_at ASC, id ASC LIMIT 1`);
      if (!first) throw new ApiError(400, "CUSTOMER_REQUIRED", "customer_id is required when no customers exist");
      customerId = first.id;
    }
  } else {
    customerId = claims.sub;
  }
  const customer = getCustomerRow(core, customerId);
  if (!customer) throw new ApiError(404, "CUSTOMER_NOT_FOUND", `Customer '${customerId}' was not found`);

  let restaurantId = readString(body, ["restaurant_id", "restaurantId", "restaurant"], { max: 100 });
  if (!restaurantId) {
    const first = core.first<{ id: string }>(`SELECT id FROM restaurants ORDER BY created_at ASC, id ASC LIMIT 1`);
    if (!first) throw new ApiError(400, "RESTAURANT_REQUIRED", "restaurant_id is required (or create restaurants via /api/eval/actors)");
    restaurantId = first.id;
  }
  const restaurant = getRestaurantRow(core, restaurantId);
  if (!restaurant) throw new ApiError(404, "RESTAURANT_NOT_FOUND", `Restaurant '${restaurantId}' was not found`);

  const destination = extractDestination(body, customer);
  const normalized = normalizeOrderItems(body.items ?? body.order_items ?? body.orderItems ?? body.line_items);

  let total: number;
  const totalRaw = firstDefined(body, ["total", "total_amount", "totalAmount", "amount"]);
  const centsRaw = firstDefined(body, ["total_cents", "totalCents", "amount_cents"]);
  if (totalRaw !== undefined) {
    if (typeof totalRaw !== "number" || !Number.isFinite(totalRaw) || totalRaw < 0 || totalRaw > 10_000_000) {
      throw new ApiError(400, "VALIDATION_ERROR", "total must be a non-negative number", { field: "total" });
    }
    total = roundMoney(totalRaw);
  } else if (centsRaw !== undefined) {
    if (typeof centsRaw !== "number" || !Number.isFinite(centsRaw) || centsRaw < 0 || centsRaw > 1_000_000_000) {
      throw new ApiError(400, "VALIDATION_ERROR", "total_cents must be a non-negative number", { field: "total_cents" });
    }
    total = roundMoney(centsRaw / 100);
  } else {
    total = normalized.computedTotal ?? 0;
  }

  const prepSeconds =
    readNumber(body, ["estimated_prep_seconds", "estimatedPrepSeconds", "prep_seconds", "prepSeconds"], {
      min: 0,
      max: 7200,
      integer: true,
    }) ?? cfg.prepSeconds;
  const currency = (
    readString(body, ["currency"], { min: 3, max: 3, default: "USD", field: "currency" }) || "USD"
  ).toUpperCase();
  const promisedAt = extractPromisedAt(body, now, cfg.promisedDeliverySeconds);

  return core.tx(() => {
    const existing = core.first<{
      request_hash: string;
      order_id: string;
      status_code: number;
      response_json: string;
    }>(`SELECT * FROM idempotency WHERE customer_id = ? AND key = ?`, customerId, idempotencyKey);
    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw new ApiError(409, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used with a different request", {
          idempotency_key: idempotencyKey,
          order_id: existing.order_id,
        });
      }
      return { status: existing.status_code, body: JSON.parse(existing.response_json), replayed: true };
    }

    const orderId = newId("order");
    const eta = estimateEta({
      status: "PLACED",
      restaurant: { lat: restaurant.lat, lng: restaurant.lng },
      destination,
      now,
      speedMps: cfg.riderSpeedMps,
      prepSeconds,
    });

    const surge = surgeQuote(core, { lat: restaurant.lat, lng: restaurant.lng }, cfg.dispatchRadiusKm, now, total);
    core.exec(
      `INSERT INTO orders (
        id, customer_id, restaurant_id, status, total, currency, payment_status, idempotency_key, request_hash,
        items_json, delivery_lat, delivery_lng, estimated_prep_seconds, promised_at, created_at, updated_at,
        eta_seconds, eta_updated_at, distance_remaining_km,
        surge_multiplier, surge_fee, rider_payout, surge_level, surge_supply, surge_demand
      ) VALUES (?, ?, ?, 'PLACED', ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      orderId,
      customerId,
      restaurantId,
      total,
      currency,
      idempotencyKey,
      requestHash,
      JSON.stringify(normalized.items),
      destination.lat,
      destination.lng,
      prepSeconds,
      promisedAt,
      now,
      now,
      eta.etaSeconds,
      now,
      eta.distanceKm,
      surge.multiplier,
      surge.fee,
      surge.rider_payout,
      surge.level,
      surge.supply_slots,
      surge.demand_orders,
    );

    const row = getOrderRow(core, orderId)!;
    const response = { ...serializeOrder(core, row, now) };
    const responseJson = JSON.stringify(response);
    core.exec(
      `INSERT INTO idempotency (customer_id, key, request_hash, order_id, status_code, response_json, created_at)
       VALUES (?, ?, ?, ?, 201, ?, ?)`,
      customerId,
      idempotencyKey,
      requestHash,
      orderId,
      responseJson,
      now,
    );
    return { status: 201, body: response, replayed: false };
  });
}

export interface StatusUpdateResult {
  order: OrderRow;
  body: Json;
  previousStatus: string;
  transitioned: boolean;
}

/** Applies a status transition atomically, then schedules async follow-up work and broadcasts. */
export async function applyStatusUpdate(
  core: TomatoCore,
  orderId: string,
  actor: StatusActor,
  targetInput: string,
  cancelReason?: string | null,
): Promise<StatusUpdateResult> {
  const target = targetInput.toUpperCase();
  if (!isOrderStatus(target)) {
    throw new ApiError(400, "VALIDATION_ERROR", `Unknown order status '${targetInput}'`, {
      allowed: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"],
    });
  }
  const now = Date.now();

  const result = core.tx(() => {
    const order = getOrderRow(core, orderId);
    if (!order) throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${orderId}' was not found`);
    const decision = decideStatusUpdate(
      {
        status: order.status as OrderStatus,
        customer_id: order.customer_id,
        restaurant_id: order.restaurant_id,
        rider_id: order.rider_id,
        payment_status: order.payment_status,
      },
      actor,
      target,
    );
    if (!decision.ok) throw new ApiError(decision.status, decision.code, decision.message);

    const previousStatus = order.status;
    const reason = target === "CANCELLED" ? (cancelReason ?? "").trim().slice(0, 500) || null : null;

    if (target === "ACCEPTED") {
      const eta = computeOrderEta(core, order, now, { status: "ACCEPTED", acceptedAt: now });
      core.exec(
        `UPDATE orders SET status = ?, accepted_at = ?, updated_at = ?, eta_seconds = ?, eta_updated_at = ?, distance_remaining_km = ? WHERE id = ?`,
        target,
        now,
        now,
        eta.etaSeconds,
        now,
        eta.distanceKm,
        orderId,
      );
    } else if (target === "READY") {
      const eta = computeOrderEta(core, { ...order, accepted_at: order.accepted_at ?? now }, now, { status: "READY", riderId: null });
      const restaurant = getRestaurantRow(core, order.restaurant_id);
      const cfg = getConfig(core.env);
      const surge = restaurant
        ? surgeQuote(core, { lat: restaurant.lat, lng: restaurant.lng }, cfg.dispatchRadiusKm, now, order.total)
        : null;
      core.exec(
        `UPDATE orders SET status = ?, ready_at = ?, updated_at = ?, eta_seconds = ?, eta_updated_at = ?, distance_remaining_km = ?, dispatch_rounds = 0,
           surge_multiplier = ?, surge_fee = ?, rider_payout = ?, surge_level = ?, surge_supply = ?, surge_demand = ?
         WHERE id = ?`,
        target,
        now,
        now,
        eta.etaSeconds,
        now,
        eta.distanceKm,
        surge?.multiplier ?? 1,
        surge?.fee ?? 0,
        surge?.rider_payout ?? 0,
        surge?.level ?? "NORMAL",
        surge?.supply_slots ?? 0,
        surge?.demand_orders ?? 0,
        orderId,
      );
      // Queue only. A short coalescing window lets simultaneous READY requests be
      // prioritized by surge-adjusted payout before the alarm worker assigns scarce riders.
      enqueueReadyDispatch(core, orderId, now, surge?.priority ?? 1, cfg.dispatchDebounceMs);
    } else if (target === "PICKED_UP") {
      const eta = computeOrderEta(core, order, now, { status: "PICKED_UP" });
      core.exec(
        `UPDATE orders SET status = ?, picked_up_at = ?, updated_at = ?, eta_seconds = ?, eta_updated_at = ?, distance_remaining_km = ? WHERE id = ?`,
        target,
        now,
        now,
        eta.etaSeconds,
        now,
        eta.distanceKm,
        orderId,
      );
    } else if (target === "DELIVERED") {
      core.exec(
        `UPDATE orders SET status = ?, delivered_at = ?, updated_at = ?, eta_seconds = 0, eta_updated_at = ?, distance_remaining_km = 0 WHERE id = ?`,
        target,
        now,
        now,
        now,
        orderId,
      );
    } else {
      // CANCELLED
      core.exec(
        `UPDATE orders SET status = ?, cancelled_at = ?, updated_at = ?, cancel_reason = ?, eta_seconds = NULL, eta_updated_at = ?, distance_remaining_km = NULL WHERE id = ?`,
        target,
        now,
        now,
        reason,
        now,
        orderId,
      );
      core.exec(
        `UPDATE offers SET status = 'CANCELLED', responded_at = ? WHERE order_id = ? AND status = 'PENDING'`,
        now,
        orderId,
      );
      removeJobsForOrder(core, orderId);
    }

    const updated = getOrderRow(core, orderId)!;
    return { order: updated, previousStatus, previousRiderId: order.rider_id };
  });

  let freedRiderCapacity = false;
  if (result.order.status === "DELIVERED") freedRiderCapacity = true;
  if (result.order.status === "CANCELLED" && result.previousRiderId) freedRiderCapacity = true;
  if (freedRiderCapacity) enqueueWaitingOrders(core, now);

  await core.scheduleNextAlarm();
  core.hub.broadcast(
    orderId,
    buildTrackingEvent(core, result.order, "status", {
      previous_status: result.previousStatus,
      cancel_reason: result.order.cancel_reason,
    }),
  );

  return {
    order: result.order,
    body: serializeOrder(core, result.order),
    previousStatus: result.previousStatus,
    transitioned: true,
  };
}
