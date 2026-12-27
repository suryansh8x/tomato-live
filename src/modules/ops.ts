import type { TomatoCore } from "../core";
import { classifyDelay, classifyDelayText, delayReasonLabel } from "../domain/delay";
import { ApiError } from "../lib/errors";
import { asObject } from "../lib/validate";
import { classifyOrderDelay, delayInputForOrder, getOrderRow, type Json } from "./orders";
import type { OrderRow } from "../types";

function classifyRow(core: TomatoCore, order: OrderRow, now: number) {
  const classification = classifyOrderDelay(core, order, now);
  return {
    order_id: order.id,
    status: order.status,
    primary_reason: classification.primary_reason,
    delay_reason: classification.primary_reason,
    label: delayReasonLabel(classification.primary_reason),
    is_late: classification.is_late,
    at_risk: classification.at_risk,
    severity: classification.severity,
    labels: classification.labels,
    explanation: classification.explanation,
    minutes_past_due: classification.minutes_past_due,
    eta_seconds: classification.eta_seconds,
    promised_at: classification.promised_at,
    classification,
  };
}

/** Ops view: classify every active order (and optionally recent delivered orders). */
export function listDelayClassifications(core: TomatoCore, options: { includeDelivered?: boolean; limit?: number } = {}): Json {
  const now = Date.now();
  const limit = Math.min(500, Math.max(1, options.limit ?? 200));
  const statuses = options.includeDelivered
    ? `('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED')`
    : `('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP')`;
  const rows = core.all<OrderRow>(`SELECT * FROM orders WHERE status IN ${statuses} ORDER BY created_at DESC LIMIT ?`, limit);
  const delays = rows.map((row) => classifyRow(core, row, now));
  const byReason: Record<string, number> = {};
  for (const d of delays) byReason[d.primary_reason] = (byReason[d.primary_reason] ?? 0) + 1;
  const flagged = delays.filter((d) => d.is_late || d.at_risk);
  return {
    generated_at: new Date(now).toISOString(),
    total_orders: delays.length,
    flagged_orders: flagged.length,
    summary: {
      late: delays.filter((d) => d.is_late).length,
      at_risk: delays.filter((d) => d.at_risk).length,
      on_track: delays.length - flagged.length,
      by_reason: byReason,
    },
    delays: delays.sort((a, b) => Number(b.is_late) - Number(a.is_late) || Number(b.at_risk) - Number(a.at_risk)),
  };
}

/**
 * Classify either a real order (order_id), several orders (order_ids), or a free-text
 * delay note (text/reason/message) into an ops taxonomy.
 */
export function classifyForOps(core: TomatoCore, bodyValue: unknown): Json {
  const body = asObject(bodyValue);
  const now = Date.now();

  if (typeof body.order_id === "string" || typeof body.orderId === "string") {
    const orderId = String(body.order_id ?? body.orderId);
    const order = getOrderRow(core, orderId);
    if (!order) throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${orderId}' was not found`);
    const result = classifyRow(core, order, now);
    return { order_id: orderId, classification: result.classification, delay: result };
  }

  if (Array.isArray(body.order_ids ?? body.orderIds)) {
    const ids = (body.order_ids ?? body.orderIds) as unknown[];
    if (ids.length === 0 || ids.length > 200 || ids.some((id) => typeof id !== "string")) {
      throw new ApiError(400, "VALIDATION_ERROR", "order_ids must be an array of 1-200 order id strings", { field: "order_ids" });
    }
    const results = ids.map((id) => {
      const order = getOrderRow(core, id as string);
      if (!order) throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${id}' was not found`);
      return classifyRow(core, order, now);
    });
    return { count: results.length, results };
  }

  const textRaw = body.text ?? body.reason ?? body.message ?? body.complaint ?? body.description;
  if (typeof textRaw === "string" && textRaw.trim().length > 0) {
    const classification = classifyDelayText(textRaw.trim());
    return { input: textRaw.trim(), classification };
  }

  throw new ApiError(400, "VALIDATION_ERROR", "Provide order_id, order_ids, or text/reason to classify", {
    accepted_fields: ["order_id", "order_ids", "text", "reason", "message"],
  });
}

export { classifyDelay, delayInputForOrder };
