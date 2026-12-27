import type { TomatoCore } from "../core";
import { getConfig } from "../env";
import { newId } from "../lib/ids";
import { nearestOnlineRiders } from "./candidates";
import { buildTrackingEvent, getOrderRow, getRestaurantRow, type Json } from "./orders";
import { enqueueDispatch, enqueueWaitingOrders, retryDelayMs } from "./queue";
import { baseRiderPayout, computeSurge, quoteFromBase } from "./surge";
import type { JobRow, OfferRow, OrderRow } from "../types";

export { nearestOnlineRiders } from "./candidates";
export type { CandidateOptions } from "./candidates";

/**
 * Marks elapsed offers EXPIRED and queues the next dispatch for affected READY orders.
 * Must be called inside a transaction (or in autocommit context before querying due jobs).
 */
export function expireOffersTx(core: TomatoCore, now: number): OfferRow[] {
  const expired = core.all<OfferRow>(`SELECT * FROM offers WHERE status = 'PENDING' AND expires_at <= ?`, now);
  if (expired.length === 0) return [];
  core.exec(`UPDATE offers SET status = 'EXPIRED', responded_at = ? WHERE status = 'PENDING' AND expires_at <= ?`, now, now);
  const seen = new Set<string>();
  for (const offer of expired) {
    if (seen.has(offer.order_id)) continue;
    seen.add(offer.order_id);
    const order = core.first<{ status: string; rider_id: string | null }>(
      `SELECT status, rider_id FROM orders WHERE id = ?`,
      offer.order_id,
    );
    if (order && order.status === "READY" && !order.rider_id) {
      enqueueDispatch(core, offer.order_id, now, 0, now);
    }
  }
  return expired;
}

export interface DispatchResult {
  action: string;
  rider_id?: string;
  offers?: Array<{ offer_id: string; order_id: string; expires_at: number }>;
  batch_id?: string | null;
  retry_at?: number;
}

/**
 * The dispatch worker body: chooses the nearest eligible rider and creates either one offer
 * or a two-order batch offer. Surge is recomputed at offer time, written to the order and
 * offer, and the rider payout (including surge bonus) is locked on the offer. Runs only
 * from Durable Object alarms, never from an HTTP request.
 */
export function dispatchOrder(core: TomatoCore, orderId: string, attempts: number, now = Date.now()): DispatchResult {
  const cfg = getConfig(core.env);
  const radiusKm = cfg.dispatchRadiusKm;

  return core.tx(() => {
    const order = getOrderRow(core, orderId);
    if (!order || order.status !== "READY" || order.rider_id) return { action: "noop" };

    const activeOffer = core.first<OfferRow>(
      `SELECT * FROM offers WHERE order_id = ? AND status = 'PENDING' AND expires_at > ? LIMIT 1`,
      orderId,
      now,
    );
    if (activeOffer) return { action: "waiting_for_offer_response" };

    const restaurant = getRestaurantRow(core, order.restaurant_id);
    if (!restaurant) return { action: "noop" };
    const restaurantPoint = { lat: restaurant.lat, lng: restaurant.lng };

    const candidates = nearestOnlineRiders(core, restaurantPoint, radiusKm, now, {
      requireCapacity: true,
      excludeOrderId: orderId,
      limit: 5,
    });

    if (candidates.length === 0) {
      const rounds = order.dispatch_rounds + 1;
      core.exec(`UPDATE orders SET dispatch_rounds = ? WHERE id = ?`, rounds, orderId);
      const nextAttempt = attempts + 1;
      if (nextAttempt <= cfg.maxDispatchRetries) {
        const retryAt = now + retryDelayMs(nextAttempt);
        const retryQuote = quoteFromBase(computeSurge(core, restaurantPoint, radiusKm, now), order.total);
        enqueueDispatch(core, orderId, retryAt, nextAttempt, now, retryQuote.priority);
        return { action: "no_candidate", retry_at: retryAt };
      }
      return { action: "retries_exhausted" };
    }

    const nearest = candidates[0];
    let expiresAt = now + cfg.offerTimeoutMs;
    const ordersToOffer: Array<{ order: OrderRow; distance: number }> = [{ order, distance: nearest.distance_km }];

    // Bonus: batch a second READY order from the same restaurant onto this rider's route.
    // Case 1: another READY order is already waiting -> offer both together (2 offers, 1 route).
    if (nearest.free_slots >= 2) {
      const partner = core.first<OrderRow>(
        `SELECT o.* FROM orders o
         WHERE o.status = 'READY' AND o.rider_id IS NULL AND o.restaurant_id = ? AND o.id <> ?
           AND NOT EXISTS (
             SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING' AND f.expires_at > ?
           )
           AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.rider_id = ?)
         ORDER BY o.created_at ASC, o.id ASC LIMIT 1`,
        order.restaurant_id,
        orderId,
        now,
        nearest.rider_id,
      );
      if (partner) ordersToOffer.push({ order: partner, distance: nearest.distance_km });
    }

    // Case 2: the rider already holds a single pending offer from this same restaurant
    // (the first order became READY a moment earlier). Merge both into one batch, keeping
    // the existing offer's expiry so the original response window is never extended.
    let mergeIntoExisting: OfferRow | null = null;
    if (ordersToOffer.length === 1) {
      mergeIntoExisting = core.first<OfferRow>(
        `SELECT f.* FROM offers f JOIN orders o ON o.id = f.order_id
         WHERE f.rider_id = ? AND f.status = 'PENDING' AND f.expires_at > ? AND f.batch_size = 1
           AND o.restaurant_id = ? AND o.status = 'READY' AND o.rider_id IS NULL AND f.order_id <> ?
         ORDER BY f.created_at ASC LIMIT 1`,
        nearest.rider_id,
        now,
        order.restaurant_id,
        orderId,
      );
      if (mergeIntoExisting) {
        expiresAt = mergeIntoExisting.expires_at;
        ordersToOffer.push({ order, distance: nearest.distance_km });
        ordersToOffer.shift(); // the existing offer is route stop 1; the current order is stop 2
      }
    }

    const batchSize = mergeIntoExisting ? 2 : ordersToOffer.length;
    const batchId = batchSize > 1 ? newId("batch") : null;
    const offers: Array<{ offer_id: string; order_id: string; expires_at: number }> = [];
    const surgeBase = computeSurge(core, restaurantPoint, radiusKm, now);

    if (mergeIntoExisting && batchId) {
      core.exec(
        `UPDATE offers SET batch_id = ?, batch_size = 2, route_sequence = 1 WHERE id = ? AND status = 'PENDING'`,
        batchId,
        mergeIntoExisting.id,
      );
    }

    ordersToOffer.forEach((entry, index) => {
      const offerId = newId("offer");
      const sequence = mergeIntoExisting ? 2 : index + 1;
      const quote = quoteFromBase(surgeBase, entry.order.total);
      core.exec(
        `UPDATE orders SET surge_multiplier = ?, surge_fee = ?, rider_payout = ?, surge_level = ?, surge_supply = ?, surge_demand = ? WHERE id = ?`,
        quote.multiplier,
        quote.fee,
        quote.rider_payout,
        quote.level,
        quote.supply_slots,
        quote.demand_orders,
        entry.order.id,
      );
      core.exec(
        `INSERT INTO offers (
           id, order_id, rider_id, status, distance_km, created_at, expires_at, batch_id, batch_size, route_sequence,
           surge_multiplier, base_payout, rider_payout, surge_bonus
         ) VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        offerId,
        entry.order.id,
        nearest.rider_id,
        entry.distance,
        now,
        expiresAt,
        batchId,
        batchSize,
        sequence,
        quote.multiplier,
        quote.base_rider_payout,
        quote.rider_payout,
        quote.surge_bonus,
      );
      offers.push({ offer_id: offerId, order_id: entry.order.id, expires_at: expiresAt });
    });

    return { action: "offered", rider_id: nearest.rider_id, offers, batch_id: batchId };
  });
}

/** Durable Object alarm handler: expire offers, drain due jobs by surge-adjusted payout, re-arm. */
export async function runAlarm(core: TomatoCore): Promise<void> {
  const started = Date.now();
  for (let pass = 0; pass < 60; pass++) {
    const now = Date.now();
    let dueJobs: Array<Pick<JobRow, "id" | "order_id" | "attempts">> = [];
    let expiredOrders: string[] = [];
    core.tx(() => {
      const expired = expireOffersTx(core, now);
      expiredOrders = Array.from(new Set(expired.map((o) => o.order_id)));
      dueJobs = core.all<Pick<JobRow, "id" | "order_id" | "attempts">>(
        `SELECT id, order_id, attempts FROM jobs WHERE available_at <= ?
         ORDER BY priority DESC, available_at ASC, id ASC LIMIT 50`,
        now,
      );
      for (const job of dueJobs) core.exec(`DELETE FROM jobs WHERE id = ?`, job.id);
    });

    for (const orderId of expiredOrders) {
      const order = getOrderRow(core, orderId);
      if (order && order.status === "READY" && !order.rider_id) {
        core.hub.broadcast(
          orderId,
          buildTrackingEvent(core, order, "dispatch_update", {
            message: "The rider offer expired after the timeout; dispatching to the next rider.",
          }),
        );
      }
    }

    for (const job of dueJobs) {
      try {
        dispatchOrder(core, job.order_id, job.attempts, Date.now());
      } catch (err) {
        console.error("dispatch job failed", job.order_id, err);
      }
      if (Date.now() - started > 8000) break;
    }

    if (dueJobs.length === 0) {
      if (expiredOrders.length === 0) break;
      continue;
    }
    if (Date.now() - started > 8000) break;
  }
  await core.scheduleNextAlarm();
}

/** Exposed for tests/tools: queue all waiting READY orders and wake the worker. */
export async function kickWaitingOrders(core: TomatoCore, now = Date.now()): Promise<number> {
  const count = enqueueWaitingOrders(core, now);
  if (count > 0) await core.scheduleNextAlarm();
  return count;
}

export function serializeOffer(core: TomatoCore, offer: OfferRow, now = Date.now()): Json {
  const order = getOrderRow(core, offer.order_id);
  const basePayout = offer.base_payout ?? baseRiderPayout(order?.total ?? 0);
  const riderPayout = offer.rider_payout ?? basePayout;
  return {
    offer_id: offer.id,
    order_id: offer.order_id,
    status: offer.status,
    expires_at: new Date(offer.expires_at).toISOString(),
    expires_in_seconds: Math.max(0, Math.ceil((offer.expires_at - now) / 1000)),
    created_at: new Date(offer.created_at).toISOString(),
    distance_km: Math.round(offer.distance_km * 1000) / 1000,
    batch_id: offer.batch_id,
    batch_size: offer.batch_size,
    route_sequence: offer.route_sequence,
    total: order?.total ?? null,
    surge_multiplier: offer.surge_multiplier ?? 1,
    surge_level: order?.surge_level ?? "NORMAL",
    base_payout: basePayout,
    rider_payout: riderPayout,
    surge_bonus: offer.surge_bonus ?? Math.max(0, Math.round((riderPayout - basePayout) * 100) / 100),
    restaurant_id: order?.restaurant_id ?? null,
    order_status: order?.status ?? null,
    delivery: order ? { lat: order.delivery_lat, lng: order.delivery_lng } : null,
  };
}
