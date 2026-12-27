import type { TomatoCore } from "../core";
import { getConfig } from "../env";
import { ApiError } from "../lib/errors";
import { geohash5 } from "../lib/geo";
import { serializeOffer, expireOffersTx } from "./dispatch";
import {
  buildTrackingEvent,
  computeOrderEta,
  getOfferRow,
  getOrderRow,
  getRiderLocationRow,
  getRiderRow,
  isRiderOnline,
  iso,
  serializeOrder,
  type Json,
} from "./orders";
import { enqueueDispatch, enqueueWaitingOrders } from "./queue";
import type { OfferRow, OrderRow } from "../types";

export interface LocationResult {
  body: Json;
}

/** Store one rider ping, recompute ETA for active orders, and wake dispatch if the rider just came online. */
export async function ingestLocation(core: TomatoCore, riderId: string, lat: number, lng: number): Promise<LocationResult> {
  const cfg = getConfig(core.env);
  const now = Date.now();
  if (!getRiderRow(core, riderId)) throw new ApiError(404, "RIDER_NOT_FOUND", `Rider '${riderId}' was not found`);

  const result = core.tx(() => {
    const prev = getRiderLocationRow(core, riderId);
    const wasOffline = !prev || !isRiderOnline(prev.last_seen, now, cfg.riderOfflineMs);
    const cell = geohash5(lat, lng);
    core.exec(
      `INSERT INTO rider_locations (rider_id, lat, lng, geo_cell, last_seen)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(rider_id) DO UPDATE SET lat = excluded.lat, lng = excluded.lng, geo_cell = excluded.geo_cell, last_seen = excluded.last_seen`,
      riderId,
      lat,
      lng,
      cell,
      now,
    );

    const active = core.all<OrderRow>(
      `SELECT * FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP') ORDER BY created_at ASC`,
      riderId,
    );
    const etaUpdates: Array<{ order_id: string; eta_seconds: number | null; distance_remaining_km: number | null }> = [];
    for (const order of active) {
      const eta = computeOrderEta(core, order, now, { riderLocation: { lat, lng } });
      core.exec(
        `UPDATE orders SET eta_seconds = ?, eta_updated_at = ?, distance_remaining_km = ? WHERE id = ?`,
        eta.etaSeconds,
        now,
        eta.distanceKm,
        order.id,
      );
      etaUpdates.push({ order_id: order.id, eta_seconds: eta.etaSeconds, distance_remaining_km: eta.distanceKm });
    }

    const queuedOrders = wasOffline ? enqueueWaitingOrders(core, now) : 0;
    return { wasOffline, active, etaUpdates, queuedOrders };
  });

  if (result.queuedOrders > 0) await core.scheduleNextAlarm();

  const etaByOrder = new Map(result.etaUpdates.map((u) => [u.order_id, u]));
  for (const old of result.active) {
    const fresh = getOrderRow(core, old.id);
    if (!fresh) continue;
    core.hub.broadcast(
      fresh.id,
      buildTrackingEvent(core, fresh, "location", {
        location: { lat, lng, rider_id: riderId, last_seen: iso(now) },
        eta_seconds: etaByOrder.get(fresh.id)?.eta_seconds ?? null,
        distance_remaining_km: etaByOrder.get(fresh.id)?.distance_remaining_km ?? null,
      }),
    );
  }

  return {
    body: {
      ok: true,
      rider_id: riderId,
      lat,
      lng,
      online: true,
      last_seen: iso(now),
      was_offline: result.wasOffline,
      eta_updates: result.etaUpdates,
      queued_orders: result.queuedOrders,
    },
  };
}

/** Expire elapsed offers and broadcast dispatch notices for READY orders still waiting. */
export async function expireOffersAndNotify(core: TomatoCore, now = Date.now()): Promise<OfferRow[]> {
  const expired = core.tx(() => expireOffersTx(core, now));
  if (expired.length > 0) {
    await core.scheduleNextAlarm();
    for (const orderId of Array.from(new Set(expired.map((o) => o.order_id)))) {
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
  }
  return expired;
}

export async function listOffersForRider(core: TomatoCore, riderId: string): Promise<Json> {
  if (!getRiderRow(core, riderId)) throw new ApiError(404, "RIDER_NOT_FOUND", `Rider '${riderId}' was not found`);
  const now = Date.now();
  await expireOffersAndNotify(core, now);
  const offers = core.all<OfferRow>(
    `SELECT * FROM offers WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ? ORDER BY created_at ASC, id ASC`,
    riderId,
    now,
  );
  return { offers: offers.map((offer) => serializeOffer(core, offer, now)) };
}

function offerStateError(offer: OfferRow): ApiError {
  if (offer.status === "EXPIRED") {
    return new ApiError(409, "OFFER_EXPIRED", "Offer expired after the 30s response window; dispatch has moved on to the next rider", {
      offer_id: offer.id,
      order_id: offer.order_id,
    });
  }
  if (offer.status === "ACCEPTED") {
    return new ApiError(409, "OFFER_ALREADY_ACCEPTED", "This offer was already accepted", { offer_id: offer.id });
  }
  return new ApiError(409, "OFFER_NOT_PENDING", `Offer is no longer pending (status: ${offer.status})`, {
    offer_id: offer.id,
    status: offer.status,
  });
}

/** Mark one elapsed offer expired, queue the next rider, wake the worker, and report the expiry. */
async function expireSingleOffer(core: TomatoCore, offer: OfferRow, now: number): Promise<never> {
  core.tx(() => {
    core.exec(`UPDATE offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`, now, offer.id);
    const order = core.first<{ status: string; rider_id: string | null }>(
      `SELECT status, rider_id FROM orders WHERE id = ?`,
      offer.order_id,
    );
    if (order && order.status === "READY" && !order.rider_id) {
      enqueueDispatch(core, offer.order_id, now, 0, now);
    }
  });
  await core.scheduleNextAlarm();
  const order = getOrderRow(core, offer.order_id);
  if (order && order.status === "READY" && !order.rider_id) {
    core.hub.broadcast(
      order.id,
      buildTrackingEvent(core, order, "dispatch_update", {
        message: "The rider offer expired after the timeout; dispatching to the next rider.",
      }),
    );
  }
  throw offerStateError({ ...offer, status: "EXPIRED" });
}

export interface AcceptOfferResult {
  body: Json;
}

/**
 * Atomic accept: the offer must still be PENDING and unexpired, the order READY and
 * unassigned, and the rider below capacity. Conditional UPDATE ... RETURNING guards
 * every invariant even if two accepts arrive concurrently.
 */
export async function acceptOffer(core: TomatoCore, riderId: string, offerId: string): Promise<AcceptOfferResult> {
  const now = Date.now();
  const rider = getRiderRow(core, riderId);
  if (!rider) throw new ApiError(404, "RIDER_NOT_FOUND", `Rider '${riderId}' was not found`);
  const offer = getOfferRow(core, offerId);
  if (!offer || offer.rider_id !== riderId) {
    throw new ApiError(404, "OFFER_NOT_FOUND", `Offer '${offerId}' was not found for rider '${riderId}'`);
  }
  if (offer.status !== "PENDING") throw offerStateError(offer);
  if (offer.expires_at <= now) await expireSingleOffer(core, offer, now);

  const accepted = core.tx(() => {
    const currentOffer = getOfferRow(core, offerId)!;
    if (currentOffer.status !== "PENDING") throw offerStateError(currentOffer);
    if (currentOffer.expires_at <= now) {
      throw new ApiError(409, "OFFER_EXPIRED", "Offer expired before it could be accepted");
    }

    const order = getOrderRow(core, currentOffer.order_id);
    if (!order) throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${currentOffer.order_id}' was not found`);
    if (order.status !== "READY" || order.rider_id) {
      throw new ApiError(409, "ORDER_NOT_ASSIGNABLE", `Order is no longer available for assignment (status: ${order.status})`);
    }

    const activeCount =
      core.first<{ n: number }>(
        `SELECT COUNT(*) AS n FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')`,
        riderId,
      )?.n ?? 0;
    if (activeCount >= rider.capacity) {
      throw new ApiError(409, "RIDER_AT_CAPACITY", `Rider is already carrying the maximum of ${rider.capacity} order(s)`, {
        capacity: rider.capacity,
        active_orders: activeCount,
      });
    }

    // Conditional updates are the last line of defence against double assignment.
    const claimedOffer = core.first<{ id: string }>(
      `UPDATE offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ? AND status = 'PENDING' AND expires_at > ? RETURNING id`,
      now,
      offerId,
      now,
    );
    if (!claimedOffer) throw new ApiError(409, "OFFER_EXPIRED", "Offer is no longer pending");

    const claimedOrder = core.first<{ id: string }>(
      `UPDATE orders
       SET rider_id = ?, assigned_at = ?, updated_at = ?, batch_id = ?, batch_size = ?, route_sequence = ?
       WHERE id = ? AND status = 'READY' AND rider_id IS NULL
       RETURNING id`,
      riderId,
      now,
      now,
      currentOffer.batch_id,
      currentOffer.batch_size,
      currentOffer.route_sequence,
      order.id,
    );
    if (!claimedOrder) {
      throw new ApiError(409, "ORDER_ALREADY_ASSIGNED", "Order was already assigned to another rider");
    }

    core.exec(
      `UPDATE offers SET status = 'SUPERSEDED', responded_at = ? WHERE order_id = ? AND id <> ? AND status = 'PENDING'`,
      now,
      order.id,
      offerId,
    );

    const assignedOrder = getOrderRow(core, order.id)!;
    const eta = computeOrderEta(core, assignedOrder, now, { riderLocation: getRiderLocationRow(core, riderId) });
    core.exec(
      `UPDATE orders SET eta_seconds = ?, eta_updated_at = ?, distance_remaining_km = ? WHERE id = ?`,
      eta.etaSeconds,
      now,
      eta.distanceKm,
      order.id,
    );

    const fresh = getOrderRow(core, order.id)!;
    return { fresh, previousStatus: order.status };
  });

  await core.scheduleNextAlarm();
  core.hub.broadcast(
    accepted.fresh.id,
    buildTrackingEvent(core, accepted.fresh, "rider_assigned", {
      offer_id: offerId,
      assigned_at: iso(accepted.fresh.assigned_at),
    }),
  );

  return {
    body: {
      ok: true,
      accepted: true,
      offer_id: offerId,
      order_id: accepted.fresh.id,
      rider_id: riderId,
      order: serializeOrder(core, accepted.fresh),
    },
  };
}

/** Accept every still-pending order in a batch atomically (bonus batching flow). */
export async function acceptBatch(core: TomatoCore, riderId: string, batchId: string): Promise<Json> {
  const now = Date.now();
  const rider = getRiderRow(core, riderId);
  if (!rider) throw new ApiError(404, "RIDER_NOT_FOUND", `Rider '${riderId}' was not found`);

  const acceptedOrders = core.tx(() => {
    const batchOffers = core.all<OfferRow>(
      `SELECT * FROM offers WHERE batch_id = ? AND rider_id = ? ORDER BY route_sequence ASC, id ASC`,
      batchId,
      riderId,
    );
    if (batchOffers.length === 0) throw new ApiError(404, "BATCH_NOT_FOUND", `Batch '${batchId}' was not found for this rider`);
    const pending = batchOffers.filter((o) => o.status === "PENDING" && o.expires_at > now);
    if (pending.length === 0) throw new ApiError(409, "BATCH_EXPIRED", "No offers in this batch are pending and unexpired");

    const activeCount =
      core.first<{ n: number }>(
        `SELECT COUNT(*) AS n FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')`,
        riderId,
      )?.n ?? 0;
    if (activeCount + pending.length > rider.capacity) {
      throw new ApiError(409, "RIDER_AT_CAPACITY", `Accepting ${pending.length} order(s) would exceed capacity ${rider.capacity}`, {
        capacity: rider.capacity,
        active_orders: activeCount,
        batch_size: pending.length,
      });
    }

    const results: OrderRow[] = [];
    for (const offer of pending) {
      const order = getOrderRow(core, offer.order_id);
      if (!order || order.status !== "READY" || order.rider_id) {
        throw new ApiError(409, "BATCH_CONFLICT", `Order '${offer.order_id}' is no longer available; batch not accepted`);
      }
      const claimedOffer = core.first<{ id: string }>(
        `UPDATE offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ? AND status = 'PENDING' AND expires_at > ? RETURNING id`,
        now,
        offer.id,
        now,
      );
      if (!claimedOffer) throw new ApiError(409, "OFFER_EXPIRED", `Offer '${offer.id}' is no longer pending; batch not accepted`);
      const claimedOrder = core.first<{ id: string }>(
        `UPDATE orders SET rider_id = ?, assigned_at = ?, updated_at = ?, batch_id = ?, batch_size = ?, route_sequence = ?
         WHERE id = ? AND status = 'READY' AND rider_id IS NULL RETURNING id`,
        riderId,
        now,
        now,
        batchId,
        offer.batch_size,
        offer.route_sequence,
        offer.order_id,
      );
      if (!claimedOrder) throw new ApiError(409, "ORDER_ALREADY_ASSIGNED", `Order '${offer.order_id}' was already assigned`);
      const assigned = getOrderRow(core, offer.order_id)!;
      const eta = computeOrderEta(core, assigned, now, { riderLocation: getRiderLocationRow(core, riderId) });
      core.exec(
        `UPDATE orders SET eta_seconds = ?, eta_updated_at = ?, distance_remaining_km = ? WHERE id = ?`,
        eta.etaSeconds,
        now,
        eta.distanceKm,
        offer.order_id,
      );
      results.push(getOrderRow(core, offer.order_id)!);
    }
    return results;
  });

  await core.scheduleNextAlarm();
  for (const order of acceptedOrders) {
    core.hub.broadcast(
      order.id,
      buildTrackingEvent(core, order, "rider_assigned", {
        batch_id: batchId,
        batch_size: order.batch_size,
        route_sequence: order.route_sequence,
      }),
    );
  }

  return {
    ok: true,
    accepted: true,
    batch_id: batchId,
    rider_id: riderId,
    order_ids: acceptedOrders.map((o) => o.id),
    orders: acceptedOrders.map((o) => serializeOrder(core, o)),
  };
}

export function getRiderStatus(core: TomatoCore, riderId: string): Json {
  const cfg = getConfig(core.env);
  const now = Date.now();
  const rider = getRiderRow(core, riderId);
  if (!rider) throw new ApiError(404, "RIDER_NOT_FOUND", `Rider '${riderId}' was not found`);
  const loc = getRiderLocationRow(core, riderId);
  const online = isRiderOnline(loc?.last_seen, now, cfg.riderOfflineMs);
  const active =
    core.first<{ n: number }>(
      `SELECT COUNT(*) AS n FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')`,
      riderId,
    )?.n ?? 0;
  const pendingOffers =
    core.first<{ n: number }>(
      `SELECT COUNT(*) AS n FROM offers WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?`,
      riderId,
      now,
    )?.n ?? 0;
  return {
    id: rider.id,
    name: rider.name,
    capacity: rider.capacity,
    online,
    status: online ? "ONLINE" : "OFFLINE",
    last_seen: iso(loc?.last_seen),
    offline_after_seconds: cfg.riderOfflineMs / 1000,
    active_orders: active,
    pending_offers: pendingOffers,
    available_capacity: Math.max(0, rider.capacity - active - pendingOffers),
    location: loc
      ? { lat: loc.lat, lng: loc.lng, last_seen: iso(loc.last_seen), online }
      : null,
  };
}
