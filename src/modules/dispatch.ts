import type { TomatoCore } from "../core";
import { getConfig } from "../env";
import { geohash5Cover, haversineKm, type LatLng } from "../lib/geo";
import { newId } from "../lib/ids";
import { buildTrackingEvent, getOrderRow, getRestaurantRow, type Json } from "./orders";
import { enqueueDispatch, enqueueWaitingOrders, retryDelayMs } from "./queue";
import type { CandidateRider, JobRow, OfferRow, OrderRow } from "../types";

interface CandidateSqlRow {
  seq: number;
  rider_id: string;
  capacity: number;
  lat: number;
  lng: number;
  last_seen: number;
  active_count: number;
  pending_count: number;
}

export interface CandidateOptions {
  requireCapacity?: boolean;
  excludeOrderId?: string;
  limit?: number;
}

/**
 * Nearest online riders within radius. Location filtering uses the indexed geohash-5 cell
 * column, then exact haversine distance and radius; capacity is computed from live rows.
 */
export function nearestOnlineRiders(
  core: TomatoCore,
  center: LatLng,
  radiusKm: number,
  now: number,
  options: CandidateOptions = {},
): CandidateRider[] {
  const cfg = getConfig(core.env);
  const requireCapacity = options.requireCapacity ?? true;
  const limit = options.limit ?? 20;
  const onlineSince = now - cfg.riderOfflineMs;
  const cells = geohash5Cover(center, radiusKm);
  const bindings: unknown[] = [now, onlineSince];
  let geoClause = "";
  if (cells.length > 0) {
    geoClause = ` AND l.geo_cell IN (${cells.map(() => "?").join(",")})`;
    bindings.push(...cells);
  }
  if (options.excludeOrderId) {
    geoClause += ` AND NOT EXISTS (SELECT 1 FROM offers x WHERE x.order_id = ? AND x.rider_id = r.id)`;
    bindings.push(options.excludeOrderId);
  }
  const rows = core.all<CandidateSqlRow>(
    `SELECT r.rowid AS seq, r.id AS rider_id, r.capacity, l.lat, l.lng, l.last_seen,
       (SELECT COUNT(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')) AS active_count,
       (SELECT COUNT(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING' AND f.expires_at > ?) AS pending_count
     FROM riders r JOIN rider_locations l ON l.rider_id = r.id
     WHERE l.last_seen >= ? ${geoClause}`,
    ...bindings,
  );

  const candidates: CandidateRider[] = [];
  for (const row of rows) {
    const free = row.capacity - row.active_count - row.pending_count;
    if (requireCapacity && free <= 0) continue;
    const distance = haversineKm(center, { lat: row.lat, lng: row.lng });
    if (distance > radiusKm + 1e-9) continue;
    candidates.push({
      seq: row.seq,
      rider_id: row.rider_id,
      capacity: row.capacity,
      lat: row.lat,
      lng: row.lng,
      last_seen: row.last_seen,
      distance_km: distance,
      active_count: row.active_count,
      pending_count: row.pending_count,
      free_slots: free,
    });
  }
  // Equal distances are broken by insertion order (rowid), so eval actors.rider[0] wins a tie.
  candidates.sort((a, b) => a.distance_km - b.distance_km || a.seq - b.seq || a.rider_id.localeCompare(b.rider_id));
  return candidates.slice(0, limit);
}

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
 * or a two-order batch offer. Runs only from Durable Object alarms, never from an HTTP handler.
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
        enqueueDispatch(core, orderId, retryAt, nextAttempt, now);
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
      core.exec(
        `INSERT INTO offers (id, order_id, rider_id, status, distance_km, created_at, expires_at, batch_id, batch_size, route_sequence)
         VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?)`,
        offerId,
        entry.order.id,
        nearest.rider_id,
        entry.distance,
        now,
        expiresAt,
        batchId,
        batchSize,
        sequence,
      );
      offers.push({ offer_id: offerId, order_id: entry.order.id, expires_at: expiresAt });
    });

    return { action: "offered", rider_id: nearest.rider_id, offers, batch_id: batchId };
  });
}

/** Durable Object alarm handler: expire offers, drain due jobs, schedule the next wake-up. */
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
        `SELECT id, order_id, attempts FROM jobs WHERE available_at <= ? ORDER BY available_at ASC, id ASC LIMIT 50`,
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
    restaurant_id: order?.restaurant_id ?? null,
    order_status: order?.status ?? null,
    delivery: order ? { lat: order.delivery_lat, lng: order.delivery_lng } : null,
  };
}
