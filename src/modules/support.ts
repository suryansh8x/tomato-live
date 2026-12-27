import type { TomatoCore } from "../core";
import { classifyDelay, delayReasonLabel, type DelayClassification } from "../domain/delay";
import { getConfig } from "../env";
import {
  countOnlineRidersInRadius,
  delayInputForOrder,
  getOrderRow,
  getRestaurantRow,
  getRiderLocationRow,
  serializeOrder,
  type Json,
} from "./orders";
import { nearestOnlineRiders } from "./candidates";
import type { OfferRow, OrderRow } from "../types";

interface ToolCall {
  tool: string;
  arguments: Json;
  result: Json;
}

export type SupportIntent = "where_is_my_order" | "why_is_it_late" | "status_summary";

export interface SupportResult {
  answer: string;
  intent: SupportIntent;
  order_id: string;
  status: string;
  payment_status: string;
  eta_seconds: number | null;
  eta_at: string | null;
  delayed: boolean;
  is_late: boolean;
  at_risk: boolean;
  delay_reason: string | null;
  delay_label: string | null;
  delay_classification: DelayClassification | null;
  grounded: true;
  tool_calls: ToolCall[];
}

export function detectSupportIntent(question: string, explicitIntent?: string): SupportIntent {
  const forced = (explicitIntent || "").toLowerCase();
  if (["why_is_it_late", "why_late", "late", "delay"].includes(forced)) return "why_is_it_late";
  if (["where_is_my_order", "where", "track", "status"].includes(forced)) return "where_is_my_order";
  const q = question.toLowerCase();
  if (/\b(why|late|delay|delayed|behind|taking so long)\b/.test(q)) return "why_is_it_late";
  if (/\b(where|track|tracking|status|eta|arrive|arriving|how long|location)\b/.test(q)) return "where_is_my_order";
  return "status_summary";
}

function etaSentence(etaSeconds: number | null): string {
  if (etaSeconds === null) return "";
  if (etaSeconds <= 0) return " The ETA is now.";
  const minutes = Math.max(1, Math.round(etaSeconds / 60));
  return ` Estimated delivery is in about ${minutes} min (eta_seconds=${etaSeconds}).`;
}

/** Tool 1: order facts straight from the database. */
function toolGetOrder(core: TomatoCore, orderId: string, now: number): Json {
  const order = getOrderRow(core, orderId);
  if (!order) return { found: false, order_id: orderId };
  const s = serializeOrder(core, order, now);
  const restaurant = getRestaurantRow(core, order.restaurant_id);
  return {
    found: true,
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    total: order.total,
    restaurant: restaurant ? { id: restaurant.id, name: restaurant.name, lat: restaurant.lat, lng: restaurant.lng } : { id: order.restaurant_id },
    rider_id: order.rider_id,
    eta_seconds: s.eta_seconds,
    eta_at: s.eta_at,
    distance_remaining_km: s.distance_remaining_km,
    promised_at: s.promised_at,
    created_at: s.created_at,
    accepted_at: s.accepted_at,
    ready_at: s.ready_at,
    assigned_at: s.assigned_at,
    picked_up_at: s.picked_up_at,
    delivered_at: s.delivered_at,
    cancelled_at: s.cancelled_at,
    rider_location: s.rider_location,
  };
}

/** Tool 2: live rider location heartbeat. */
function toolGetRiderLocation(core: TomatoCore, orderId: string, now: number): Json {
  const cfg = getConfig(core.env);
  const order = getOrderRow(core, orderId);
  if (!order || !order.rider_id) return { rider_id: null, location: null };
  const loc = getRiderLocationRow(core, order.rider_id);
  if (!loc) return { rider_id: order.rider_id, location: null, online: false };
  return {
    rider_id: order.rider_id,
    location: { lat: loc.lat, lng: loc.lng, last_seen_ms: loc.last_seen, last_seen: new Date(loc.last_seen).toISOString() },
    online: now - loc.last_seen <= cfg.riderOfflineMs,
    silent_seconds: Math.max(0, Math.round((now - loc.last_seen) / 1000)),
  };
}

/** Tool 3: offer history for the order (pending, expired, accepted). */
function toolGetOfferHistory(core: TomatoCore, orderId: string, now: number): Json {
  const offers = core.all<OfferRow>(`SELECT * FROM offers WHERE order_id = ? ORDER BY created_at ASC, id ASC`, orderId);
  const pending = offers.find((o) => o.status === "PENDING" && o.expires_at > now);
  return {
    order_id: orderId,
    offer_count: offers.length,
    expired_count: offers.filter((o) => o.status === "EXPIRED").length,
    accepted_count: offers.filter((o) => o.status === "ACCEPTED").length,
    pending_offer: pending
      ? {
          offer_id: pending.id,
          rider_id: pending.rider_id,
          expires_at: new Date(pending.expires_at).toISOString(),
          expires_in_seconds: Math.max(0, Math.round((pending.expires_at - now) / 1000)),
        }
      : null,
    offers: offers.map((o) => ({
      offer_id: o.id,
      rider_id: o.rider_id,
      status: o.status,
      created_at: new Date(o.created_at).toISOString(),
      expires_at: new Date(o.expires_at).toISOString(),
      responded_at: o.responded_at ? new Date(o.responded_at).toISOString() : null,
    })),
  };
}

/** Tool 4: count online riders (with free capacity) within dispatch radius of the restaurant. */
function toolCountRidersNearby(core: TomatoCore, orderId: string, now: number): Json {
  const cfg = getConfig(core.env);
  const order = getOrderRow(core, orderId);
  if (!order) return { radius_km: cfg.dispatchRadiusKm, online_riders_with_free_capacity: 0 };
  const restaurant = getRestaurantRow(core, order.restaurant_id);
  if (!restaurant) return { radius_km: cfg.dispatchRadiusKm, online_riders_with_free_capacity: 0 };
  const center = { lat: restaurant.lat, lng: restaurant.lng };
  const withCapacity = nearestOnlineRiders(core, center, cfg.dispatchRadiusKm, now, { requireCapacity: true, limit: 100 });
  const allOnline = nearestOnlineRiders(core, center, cfg.dispatchRadiusKm, now, { requireCapacity: false, limit: 100 });
  return {
    restaurant_id: restaurant.id,
    restaurant: center,
    radius_km: cfg.dispatchRadiusKm,
    online_riders_with_free_capacity: withCapacity.length,
    online_riders_total: countOnlineRidersInRadius(core, center, cfg.dispatchRadiusKm, now),
    online_riders_without_free_capacity: Math.max(0, allOnline.length - withCapacity.length),
  };
}

/** Tool 5: evidence-based delay classification. */
function toolClassifyDelay(core: TomatoCore, orderId: string, now: number): Json {
  const order = getOrderRow(core, orderId);
  if (!order) return { error: "ORDER_NOT_FOUND" };
  const input = delayInputForOrder(core, order, now);
  const classification = classifyDelay(input);
  return {
    ...classification,
    facts: {
      ready_wait_seconds: order.ready_at ? Math.max(0, Math.round((now - order.ready_at) / 1000)) : null,
      prep_elapsed_seconds: order.accepted_at ? Math.max(0, Math.round((now - order.accepted_at) / 1000)) : null,
      online_riders_in_radius: input.online_riders_in_radius,
      expired_offer_count: input.expired_offer_count,
      pending_offer_expires_at: input.pending_offer_expires_at ? new Date(input.pending_offer_expires_at).toISOString() : null,
      radius_km: input.radius_km,
      rider_silent_seconds:
        input.rider_last_seen !== null ? Math.max(0, Math.round((now - input.rider_last_seen) / 1000)) : null,
    },
  };
}

function composeWhereAnswer(orderTool: Json, offersTool: Json): string {
  const id = orderTool.order_id;
  const status = orderTool.status;
  const eta = etaSentence(orderTool.eta_seconds);
  const name = orderTool.restaurant?.name || "the restaurant";
  if (status === "PLACED") {
    if (orderTool.payment_status !== "SUCCEEDED") {
      return `Order ${id} is currently PLACED and payment is still pending, so ${name} cannot accept it yet.${eta}`;
    }
    return `Order ${id} is currently PLACED and paid. It is waiting for ${name} to accept it.${eta}`;
  }
  if (status === "ACCEPTED") {
    return `Order ${id} has been ACCEPTED by ${name} and is being prepared.${eta}`;
  }
  if (status === "READY") {
    if (orderTool.rider_id) {
      return `Order ${id} is READY at ${name}. Rider ${orderTool.rider_id} is assigned and heading to the restaurant.${eta}`;
    }
    const offerNote = offersTool.pending_offer
      ? ` A rider has an open offer that expires in ${offersTool.pending_offer.expires_in_seconds}s.`
      : offersTool.expired_count > 0
        ? ` ${offersTool.expired_count} rider offer(s) already expired; dispatch is trying the next rider.`
        : "";
    return `Order ${id} is READY at ${name} and waiting for a rider to accept it.${offerNote}${eta}`;
  }
  if (status === "PICKED_UP") {
    return `Order ${id} has been PICKED_UP by rider ${orderTool.rider_id} and is on the way to you.${eta}`;
  }
  if (status === "DELIVERED") {
    return `Order ${id} has been DELIVERED.`;
  }
  if (status === "CANCELLED") {
    return `Order ${id} was CANCELLED.`;
  }
  return `Order ${id} is currently ${status}.${eta}`;
}

function composeWhyAnswer(orderTool: Json, classification: Json, offersTool: Json): string {
  const id = orderTool.order_id;
  const status = orderTool.status;
  const reason = classification.primary_reason as string;
  const eta = etaSentence(orderTool.eta_seconds);
  const name = orderTool.restaurant?.name || "the restaurant";
  const past = classification.minutes_past_due > 0 ? ` It is ${classification.minutes_past_due} min past the promised time.` : "";

  switch (reason) {
    case "ALREADY_CANCELLED":
      return `Order ${id} is CANCELLED, so it is no longer being delivered.`;
    case "PAYMENT_PENDING":
      return `Order ${id} is currently PLACED and payment has not succeeded yet (payment_status=${orderTool.payment_status}). ${name} cannot accept the order until payment succeeds.${past}${eta}`;
    case "AWAITING_RESTAURANT_ACCEPTANCE":
      return `Order ${id} is not currently late. It is PLACED and paid, and it is waiting for ${name} to accept it.${eta}`;
    case "RESTAURANT_NOT_ACCEPTED":
      return `Order ${id} is currently PLACED and delayed because ${name} has not accepted it yet even though payment succeeded.${past}${eta}`;
    case "PREPARING":
      return `Order ${id} is not currently late. It is ACCEPTED and ${name} is preparing it.${eta}`;
    case "PREPARATION_DELAY":
      return `Order ${id} is currently ACCEPTED and preparation is taking longer than the estimate.${past}${eta}`;
    case "DISPATCHING":
      return `Order ${id} is READY and queued for rider assignment. No rider has accepted it yet.${past}${eta}`;
    case "AWAITING_RIDER_RESPONSE": {
      const secs = offersTool.pending_offer?.expires_in_seconds;
      return `Order ${id} is READY. A rider has an open offer${secs !== undefined ? ` that expires in ${secs}s` : ""} and has not accepted it yet.${past}${eta}`;
    }
    case "RIDER_OFFER_TIMEOUT":
      return `Order ${id} is READY and delayed because ${offersTool.expired_count} rider offer(s) expired after the response window without being accepted. Dispatch is moving the order to the next eligible rider.${past}${eta}`;
    case "NO_RIDER_AVAILABLE":
      return `Order ${id} is READY and waiting because no eligible online rider with free capacity is within ${classification.facts?.radius_km ?? classification.radius_km ?? 10} km of ${name} right now.${past}${eta}`;
    case "RIDER_ASSIGNED":
      return `Order ${id} is not currently late. It is READY and rider ${orderTool.rider_id} is assigned and heading to ${name}.${eta}`;
    case "RIDER_OFFLINE":
      return `Order ${id} is READY and rider ${orderTool.rider_id} is assigned, but the rider has gone silent for ${classification.facts?.rider_silent_seconds ?? "over 60"}s and is treated as offline.${past}${eta}`;
    case "RIDER_SIGNAL_LOST":
      return `Order ${id} is PICKED_UP, but rider ${orderTool.rider_id} has stopped sending location pings for ${classification.facts?.rider_silent_seconds ?? "over 60"}s and is treated as offline.${past}${eta}`;
    case "RIDER_EN_ROUTE_LATE":
      return `Order ${id} is ${status} and running late: the live ETA is beyond the promised delivery time.${past}${eta}`;
    case "ON_THE_WAY":
      return `Order ${id} is not currently late. It is PICKED_UP and the rider is on the way.${eta}`;
    case "DELIVERED_ON_TIME":
      return `Order ${id} was DELIVERED on time. ${classification.explanation}`;
    case "DELIVERED_LATE":
      return `Order ${id} was DELIVERED late. ${classification.explanation}`;
    default:
      if (typeof reason === "string" && reason.startsWith("LATE_DUE_TO_")) {
        return `Order ${id} was DELIVERED late. ${classification.explanation}`;
      }
      return `Order ${id} is currently ${status}. ${classification.explanation}${eta}`;
  }
}

function composeStatusSummary(orderTool: Json): string {
  return composeWhereAnswer(orderTool, { pending_offer: null, expired_count: 0 });
}

/**
 * Grounded support agent. The intent router selects tools; each tool reads real order
 * data; the template only restates those tool results. No status or delay is invented.
 */
export function answerSupportQuestion(
  core: TomatoCore,
  order: OrderRow,
  question: string,
  explicitIntent?: string,
): SupportResult {
  const now = Date.now();
  const intent = detectSupportIntent(question, explicitIntent);
  const toolCalls: ToolCall[] = [];

  const orderResult = toolGetOrder(core, order.id, now);
  toolCalls.push({ tool: "get_order_status", arguments: { order_id: order.id }, result: orderResult });

  const riderResult = toolGetRiderLocation(core, order.id, now);
  toolCalls.push({ tool: "get_rider_location", arguments: { order_id: order.id }, result: riderResult });

  const offersResult = toolGetOfferHistory(core, order.id, now);
  toolCalls.push({ tool: "get_offer_history", arguments: { order_id: order.id }, result: offersResult });

  const nearbyResult = toolCountRidersNearby(core, order.id, now);
  toolCalls.push({
    tool: "count_online_riders_near_restaurant",
    arguments: { restaurant_id: order.restaurant_id, radius_km: nearbyResult.radius_km },
    result: nearbyResult,
  });

  let classificationResult: Json | null = null;
  let classification: DelayClassification | null = null;
  if (intent === "why_is_it_late" || intent === "status_summary") {
    classificationResult = toolClassifyDelay(core, order.id, now);
    const { facts: _facts, ...classificationOnly } = classificationResult;
    classification = classificationOnly as unknown as DelayClassification;
    toolCalls.push({ tool: "classify_delay", arguments: { order_id: order.id }, result: classificationResult });
  }

  let answer: string;
  if (intent === "where_is_my_order") {
    answer = composeWhereAnswer(orderResult, offersResult);
  } else if (intent === "why_is_it_late" && classificationResult) {
    answer = composeWhyAnswer(orderResult, classificationResult, offersResult);
  } else {
    answer = composeStatusSummary(orderResult);
    if (question.trim().length > 0) {
      answer = `${answer} I can answer "where is my order?" and "why is it late?" using this order's live data.`;
    }
  }

  return {
    answer,
    intent,
    order_id: order.id,
    status: String(orderResult.status),
    payment_status: String(orderResult.payment_status),
    eta_seconds: (orderResult.eta_seconds as number | null) ?? null,
    eta_at: (orderResult.eta_at as string | null) ?? null,
    delayed: Boolean(classification && (classification.is_late || classification.at_risk)),
    is_late: Boolean(classification?.is_late),
    at_risk: Boolean(classification?.at_risk),
    delay_reason: classification?.primary_reason ?? null,
    delay_label: classification ? delayReasonLabel(classification.primary_reason) : null,
    delay_classification: classification,
    grounded: true,
    tool_calls: toolCalls,
  };
}
