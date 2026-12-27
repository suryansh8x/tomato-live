import type { OrderStatus } from "./state";

export type DelaySeverity = "none" | "low" | "medium" | "high";

export interface DelayInput {
  status: OrderStatus;
  payment_status: string;
  created_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  promised_at: number;
  eta_seconds: number | null;
  rider_id: string | null;
  rider_last_seen: number | null;
  offer_count: number;
  pending_offer_expires_at: number | null;
  expired_offer_count: number;
  online_riders_in_radius: number | null;
  radius_km: number;
  now: number;
  prep_seconds: number;
  accept_sla_seconds: number;
  dispatch_grace_seconds: number;
  rider_offline_ms: number;
  offer_timeout_ms: number;
}

export interface DelayClassification {
  is_late: boolean;
  at_risk: boolean;
  primary_reason: string;
  labels: string[];
  severity: DelaySeverity;
  confidence: number;
  explanation: string;
  evidence: string[];
  minutes_past_due: number;
  forecast_late: boolean;
  promised_at: string;
  eta_seconds: number | null;
}

const REASON_LABELS: Record<string, string> = {
  ALREADY_CANCELLED: "Order was cancelled",
  PAYMENT_PENDING: "Payment is still pending, so the restaurant cannot accept the order",
  AWAITING_RESTAURANT_ACCEPTANCE: "Waiting for the restaurant to accept",
  RESTAURANT_NOT_ACCEPTED: "Restaurant has not accepted within the acceptance target",
  PREPARING: "Restaurant is preparing the order",
  PREPARATION_DELAY: "Preparation is taking longer than the estimate",
  DISPATCHING: "Ready and queued for rider assignment",
  AWAITING_RIDER_RESPONSE: "A rider has an open offer and has not responded yet",
  RIDER_OFFER_TIMEOUT: "A rider offer expired without acceptance",
  NO_RIDER_AVAILABLE: "No online rider with free capacity is within the dispatch radius",
  RIDER_ASSIGNED: "A rider is assigned and heading to the restaurant",
  RIDER_OFFLINE: "The assigned rider has gone silent and is treated as offline",
  RIDER_EN_ROUTE_LATE: "The rider is en route but the live ETA is past the promised time",
  RIDER_SIGNAL_LOST: "The assigned rider stopped sending location pings after pickup",
  ON_THE_WAY: "The rider has picked up the order and is on the way",
  DELIVERED_ON_TIME: "Delivered within the promised window",
  DELIVERED_LATE: "Delivered after the promised time",
  LATE_DUE_TO_RESTAURANT_ACCEPTANCE: "The restaurant took the longest to accept the order",
  LATE_DUE_TO_PREPARATION: "Food preparation took the largest share of the delay",
  LATE_DUE_TO_DISPATCH: "Finding and assigning a rider took the largest share of the delay",
  LATE_DUE_TO_PICKUP: "The rider took the longest to pick up after accepting",
  LATE_DUE_TO_DELIVERY: "The delivery leg took the largest share of the delay",
};

export function delayReasonLabel(reason: string): string {
  return REASON_LABELS[reason] || reason;
}

const fmtMin = (seconds: number) => `${Math.max(0, Math.round(seconds / 60))} min`;

/**
 * Deterministic, evidence-based delay classifier. It never guesses beyond timestamps,
 * live ETA, offer history, rider heartbeat and nearby-rider count supplied by callers.
 */
export function classifyDelay(input: DelayInput): DelayClassification {
  const now = input.now;
  const forecastLate = input.eta_seconds !== null && now + input.eta_seconds * 1000 > input.promised_at;
  const overdue = now > input.promised_at;
  const minutesPastDue = (at: number) => Math.max(0, Math.round(((at - input.promised_at) / 60000) * 10) / 10);
  const evidence: string[] = [
    `status=${input.status}`,
    `payment_status=${input.payment_status}`,
    `promised_at=${new Date(input.promised_at).toISOString()}`,
  ];
  if (input.eta_seconds !== null) evidence.push(`eta_seconds=${input.eta_seconds}`);

  const make = (
    primary_reason: string,
    is_late: boolean,
    at_risk: boolean,
    severity: DelaySeverity,
    explanation: string,
    extraLabels: string[] = [],
    minutes = minutesPastDue(now),
  ): DelayClassification => ({
    is_late,
    at_risk,
    primary_reason,
    labels: Array.from(new Set([primary_reason, ...extraLabels])),
    severity,
    confidence: 0.95,
    explanation,
    evidence,
    minutes_past_due: minutes,
    forecast_late: forecastLate,
    promised_at: new Date(input.promised_at).toISOString(),
    eta_seconds: input.eta_seconds,
  });

  if (input.status === "CANCELLED") {
    return make("ALREADY_CANCELLED", false, false, "none", "The order was cancelled, so it is no longer in delivery.");
  }

  if (input.status === "DELIVERED") {
    const deliveredAt = input.delivered_at ?? now;
    const late = deliveredAt > input.promised_at;
    if (!late) {
      return make(
        "DELIVERED_ON_TIME",
        false,
        false,
        "none",
        `Delivered ${fmtMin(Math.max(0, deliveredAt - input.created_at))} after the order was placed, inside the promised window.`,
        [],
        0,
      );
    }

    const phases: Array<{ key: string; seconds: number }> = [];
    if (input.accepted_at !== null) phases.push({ key: "LATE_DUE_TO_RESTAURANT_ACCEPTANCE", seconds: input.accepted_at - input.created_at });
    if (input.accepted_at !== null && input.ready_at !== null) phases.push({ key: "LATE_DUE_TO_PREPARATION", seconds: input.ready_at - input.accepted_at });
    if (input.ready_at !== null && input.assigned_at !== null) phases.push({ key: "LATE_DUE_TO_DISPATCH", seconds: input.assigned_at - input.ready_at });
    if (input.assigned_at !== null && input.picked_up_at !== null) phases.push({ key: "LATE_DUE_TO_PICKUP", seconds: input.picked_up_at - input.assigned_at });
    if (input.picked_up_at !== null) phases.push({ key: "LATE_DUE_TO_DELIVERY", seconds: deliveredAt - input.picked_up_at });
    phases.sort((a, b) => b.seconds - a.seconds);
    const dominant = phases[0] || { key: "DELIVERED_LATE", seconds: 0 };
    for (const phase of phases) evidence.push(`${phase.key.toLowerCase()}_seconds=${Math.max(0, Math.round(phase.seconds))}`);
    const extra = phases.slice(1, 3).map((p) => p.key);
    return make(
      dominant.key,
      true,
      true,
      "high",
      `Delivered ${minutesPastDue(deliveredAt)} min after the promised time. Largest phase: ${delayReasonLabel(dominant.key).toLowerCase()} (${fmtMin(Math.max(0, dominant.seconds))}).`,
      ["DELIVERED_LATE", ...extra],
      minutesPastDue(deliveredAt),
    );
  }

  if (input.status === "PLACED") {
    if (input.payment_status !== "SUCCEEDED") {
      evidence.push(`payment_age_seconds=${Math.max(0, Math.round((now - input.created_at) / 1000))}`);
      return make(
        "PAYMENT_PENDING",
        overdue,
        true,
        overdue ? "high" : "medium",
        "Payment has not succeeded yet. The restaurant is not allowed to accept the order until the payment webhook confirms payment.",
        overdue ? ["PAST_PROMISED_TIME"] : [],
      );
    }
    const waitSeconds = (now - input.created_at) / 1000;
    evidence.push(`accept_wait_seconds=${Math.round(waitSeconds)}`);
    if (waitSeconds > input.accept_sla_seconds || overdue) {
      return make(
        "RESTAURANT_NOT_ACCEPTED",
        true,
        true,
        overdue ? "high" : "medium",
        `Payment succeeded, but the restaurant has not accepted the order after ${fmtMin(waitSeconds)} (acceptance target ${fmtMin(input.accept_sla_seconds)}).`,
      );
    }
    return make(
      "AWAITING_RESTAURANT_ACCEPTANCE",
      false,
      false,
      "none",
      `Payment succeeded and the order is waiting for the restaurant to accept it (${fmtMin(waitSeconds)} so far).`,
    );
  }

  if (input.status === "ACCEPTED") {
    const prepElapsed = input.accepted_at !== null ? (now - input.accepted_at) / 1000 : 0;
    const prepRemaining = Math.max(0, input.prep_seconds - prepElapsed);
    evidence.push(`prep_elapsed_seconds=${Math.round(prepElapsed)}`, `prep_estimate_seconds=${input.prep_seconds}`);
    if (prepElapsed > input.prep_seconds || forecastLate || overdue) {
      const late = overdue || (prepElapsed > input.prep_seconds * 2 && forecastLate);
      return make(
        "PREPARATION_DELAY",
        late,
        true,
        overdue ? "high" : "medium",
        `The restaurant accepted the order and has been preparing it for ${fmtMin(prepElapsed)}; the prep estimate was ${fmtMin(input.prep_seconds)}.`,
      );
    }
    return make(
      "PREPARING",
      false,
      false,
      "none",
      `The restaurant is preparing the order (about ${fmtMin(prepRemaining)} of the prep estimate remains).`,
    );
  }

  if (input.status === "READY" && !input.rider_id) {
    const waitSeconds = input.ready_at !== null ? (now - input.ready_at) / 1000 : 0;
    evidence.push(
      `ready_wait_seconds=${Math.round(waitSeconds)}`,
      `offer_count=${input.offer_count}`,
      `expired_offer_count=${input.expired_offer_count}`,
    );
    if (input.online_riders_in_radius !== null) evidence.push(`online_riders_in_radius=${input.online_riders_in_radius}`);
    const grace = input.dispatch_grace_seconds;

    if (input.online_riders_in_radius === 0) {
      const late = waitSeconds > grace || overdue;
      return make(
        "NO_RIDER_AVAILABLE",
        late,
        true,
        late ? "high" : "medium",
        `No online rider with free capacity is within ${input.radius_km} km of the restaurant. The order is READY and waiting in the dispatch queue.`,
        late ? ["PAST_DISPATCH_GRACE"] : ["DISPATCH_QUEUED"],
      );
    }

    if (input.pending_offer_expires_at !== null && input.pending_offer_expires_at > now) {
      const secondsLeft = Math.max(0, Math.round((input.pending_offer_expires_at - now) / 1000));
      evidence.push(`pending_offer_expires_in_seconds=${secondsLeft}`);
      const late = waitSeconds > grace || overdue;
      return make(
        "AWAITING_RIDER_RESPONSE",
        late,
        waitSeconds > 60 || late,
        late ? "high" : "low",
        `The order is READY. A rider has an open offer that expires in ${secondsLeft}s; no rider has accepted it yet.`,
        late ? ["PAST_DISPATCH_GRACE"] : ["DISPATCH_IN_PROGRESS"],
      );
    }

    if (input.expired_offer_count > 0) {
      return make(
        "RIDER_OFFER_TIMEOUT",
        true,
        true,
        "medium",
        `${input.expired_offer_count} rider offer(s) expired after ${Math.round(input.offer_timeout_ms / 1000)}s without being accepted. The order is READY and dispatch is moving to the next eligible rider.`,
        ["OFFER_EXPIRED"],
      );
    }

    const late = waitSeconds > grace || overdue;
    return make(
      "DISPATCHING",
      late,
      waitSeconds > 30 || late,
      late ? "high" : "low",
      "The order is READY and queued for rider assignment; no offer has been created yet.",
      late ? ["PAST_DISPATCH_GRACE"] : ["DISPATCH_IN_PROGRESS"],
    );
  }

  if (input.status === "READY" || input.status === "PICKED_UP") {
    const silentMs = input.rider_last_seen === null ? null : now - input.rider_last_seen;
    if (silentMs !== null) evidence.push(`rider_silent_seconds=${Math.round(silentMs / 1000)}`);
    const offline = silentMs === null || silentMs > input.rider_offline_ms;
    const activeStatus = input.status === "PICKED_UP";

    if (offline) {
      const reason = activeStatus ? "RIDER_SIGNAL_LOST" : "RIDER_OFFLINE";
      const late = forecastLate || overdue;
      return make(
        reason,
        late,
        true,
        late ? "high" : "medium",
        silentMs === null
          ? "The assigned rider has no recorded location heartbeat."
          : `The assigned rider has not sent a location ping for ${Math.round(silentMs / 1000)}s and is treated as offline.`,
        activeStatus ? ["RIDER_SILENT"] : [],
      );
    }

    if (forecastLate || overdue) {
      return make(
        "RIDER_EN_ROUTE_LATE",
        true,
        true,
        "high",
        activeStatus
          ? "The rider has picked up the order, but the live ETA is later than the promised delivery time."
          : "The rider is heading to the restaurant, but the live ETA is later than the promised delivery time.",
        ["ETA_PAST_PROMISED_TIME"],
      );
    }

    return make(
      activeStatus ? "ON_THE_WAY" : "RIDER_ASSIGNED",
      false,
      false,
      "none",
      activeStatus
        ? "The rider has picked up the order and is on the way; the live ETA is inside the promised window."
        : "A rider is assigned and heading to the restaurant; the live ETA is inside the promised window.",
    );
  }

  return make("DISPATCHING", false, false, "none", "No delay signal is available for the current order state.");
}

export type DelayTextCategory =
  | "WEATHER"
  | "TRAFFIC"
  | "RESTAURANT_PREP"
  | "NO_RIDER_AVAILABLE"
  | "RIDER_ISSUE"
  | "PAYMENT_ISSUE"
  | "ADDRESS_ISSUE"
  | "PLATFORM_ISSUE"
  | "PACKAGING_ISSUE"
  | "UNKNOWN";

interface TextRule {
  category: DelayTextCategory;
  patterns: string[];
  label: string;
}

const TEXT_RULES: TextRule[] = [
  { category: "WEATHER", label: "Bad weather", patterns: ["rain", "storm", "flood", "weather", "snow", "fog", "heatwave"] },
  { category: "TRAFFIC", label: "Traffic or road conditions", patterns: ["traffic", "jam", "roadblock", "accident", "construction", "diversion", "congestion"] },
  { category: "NO_RIDER_AVAILABLE", label: "No rider available", patterns: ["no rider", "no riders", "no driver", "no drivers", "couldn't find a rider", "no one accepted", "no rider accepted"] },
  { category: "RIDER_ISSUE", label: "Rider issue", patterns: ["rider", "driver", "puncture", "flat tyre", "flat tire", "breakdown", "not moving", "offline", "bike issue"] },
  { category: "RESTAURANT_PREP", label: "Restaurant preparation", patterns: ["restaurant", "kitchen", "chef", "cooking", "prep", "ingredient", "out of stock", "busy restaurant"] },
  { category: "PAYMENT_ISSUE", label: "Payment issue", patterns: ["payment", "card declined", "upi", "transaction failed", "not paid", "refund"] },
  { category: "ADDRESS_ISSUE", label: "Address or directions", patterns: ["address", "gate", "landmark", "directions", "can't find", "cannot find", "wrong location", "pin"] },
  { category: "PLATFORM_ISSUE", label: "Platform or app issue", patterns: ["app", "system", "outage", "bug", "server", "website"] },
  { category: "PACKAGING_ISSUE", label: "Packaging issue", patterns: ["spill", "leak", "packaging", "packed poorly", "missing item"] },
];

export interface DelayTextClassification {
  category: DelayTextCategory;
  label: string;
  confidence: number;
  matched_keywords: string[];
}

/** Keyword classifier for free-text delay notes supplied by ops or support. */
export function classifyDelayText(text: string): DelayTextClassification {
  const lower = text.toLowerCase();
  let best: { rule: TextRule; matches: string[] } | null = null;
  for (const rule of TEXT_RULES) {
    const matches = rule.patterns.filter((p) => lower.includes(p));
    if (matches.length > 0 && (!best || matches.length > best.matches.length)) best = { rule, matches };
  }
  if (!best) return { category: "UNKNOWN", label: "Unclassified", confidence: 0.2, matched_keywords: [] };
  const confidence = Math.min(0.98, 0.55 + 0.15 * best.matches.length);
  return {
    category: best.rule.category,
    label: best.rule.label,
    confidence: Math.round(confidence * 100) / 100,
    matched_keywords: best.matches,
  };
}
