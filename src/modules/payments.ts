import type { TomatoCore } from "../core";
import { getConfig } from "../env";
import { bytesToHex } from "../lib/bytes";
import { ApiError } from "../lib/errors";
import { asObject, readNumber, readString } from "../lib/validate";
import { verifyWebhookSignature } from "../lib/webhook";
import { buildTrackingEvent, getOrderRow, roundMoney, serializeOrder, type Json } from "./orders";
import type { OrderRow, PaymentRow } from "../types";

export interface WebhookResult {
  status: number;
  body: Json;
}

/**
 * Signed payment webhook. Signature and timestamp are verified against the raw body,
 * event ids are deduplicated, and the order is unlocked for restaurant acceptance only
 * after a successful payment event is committed. The reported amount is recorded as paid_amount.
 */
export async function processPaymentWebhook(core: TomatoCore, rawBody: string, signatureHeader: string | null): Promise<WebhookResult> {
  const cfg = getConfig(core.env);
  await verifyWebhookSignature({
    secret: cfg.webhookSecret,
    header: signatureHeader,
    rawBody,
    toleranceSeconds: cfg.webhookToleranceSeconds,
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Webhook body must be valid JSON");
  }
  const body = asObject(parsed, "Webhook body");
  const eventId = readString(body, ["id"], { required: true, min: 1, max: 200, field: "id" })!;
  const type = readString(body, ["type"], { required: true, min: 1, max: 100, field: "type" })!;
  if (type !== "payment.succeeded") {
    throw new ApiError(400, "UNSUPPORTED_EVENT", `Unsupported webhook event type '${type}'`);
  }
  const data = asObject(body.data, "data");
  const orderId = readString(data, ["order_id", "orderId"], { required: true, min: 1, max: 100, field: "data.order_id" })!;
  const amount = readNumber(data, ["amount"], { required: true, min: 0, max: 1_000_000_000, field: "data.amount" })!;

  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawBody));
  const payloadHash = bytesToHex(new Uint8Array(digest));
  const now = Date.now();

  const result = core.tx(() => {
    const existing = core.first<PaymentRow>(`SELECT * FROM payments WHERE event_id = ?`, eventId);
    if (existing) {
      if (existing.payload_hash !== payloadHash) {
        throw new ApiError(409, "PAYMENT_EVENT_REUSED", "This payment event id was already processed with a different payload", {
          event_id: eventId,
          order_id: existing.order_id,
        });
      }
      return { kind: "duplicate" as const, orderId: existing.order_id, outcome: existing.outcome, order: null as OrderRow | null };
    }

    const order = getOrderRow(core, orderId);
    if (!order) throw new ApiError(404, "ORDER_NOT_FOUND", `Order '${orderId}' was not found`);
    if (order.status === "CANCELLED") {
      throw new ApiError(409, "ORDER_CANCELLED", `Order '${orderId}' is cancelled and cannot be paid`);
    }

    if (order.payment_status === "SUCCEEDED") {
      core.exec(
        `INSERT INTO payments (event_id, order_id, amount, type, payload_hash, received_at, outcome) VALUES (?, ?, ?, ?, ?, ?, 'ALREADY_PAID')`,
        eventId,
        orderId,
        roundMoney(amount),
        type,
        payloadHash,
        now,
      );
      return { kind: "already_paid" as const, orderId, outcome: "ALREADY_PAID", order };
    }

    core.exec(
      `UPDATE orders SET payment_status = 'SUCCEEDED', paid_amount = ?, payment_id = ?, updated_at = ? WHERE id = ? AND payment_status <> 'SUCCEEDED'`,
      roundMoney(amount),
      eventId,
      now,
      orderId,
    );
    core.exec(
      `INSERT INTO payments (event_id, order_id, amount, type, payload_hash, received_at, outcome) VALUES (?, ?, ?, ?, ?, ?, 'PROCESSED')`,
      eventId,
      orderId,
      roundMoney(amount),
      type,
      payloadHash,
      now,
    );
    return { kind: "processed" as const, orderId, outcome: "PROCESSED", order: getOrderRow(core, orderId)! };
  });

  if (result.kind === "processed") {
    const fresh = result.order!;
    core.hub.broadcast(
      fresh.id,
      buildTrackingEvent(core, fresh, "payment_succeeded", {
        event_id: eventId,
        payment_status: "SUCCEEDED",
      }),
    );
    return {
      status: 200,
      body: {
        received: true,
        duplicate: false,
        event_id: eventId,
        order_id: fresh.id,
        payment_status: "SUCCEEDED",
        order: serializeOrder(core, fresh),
      },
    };
  }

  if (result.kind === "already_paid") {
    return {
      status: 200,
      body: {
        received: true,
        duplicate: true,
        already_paid: true,
        event_id: eventId,
        order_id: result.orderId,
        payment_status: "SUCCEEDED",
      },
    };
  }

  return {
    status: 200,
    body: {
      received: true,
      duplicate: true,
      event_id: eventId,
      order_id: result.orderId,
      payment_status: "SUCCEEDED",
    },
  };
}
