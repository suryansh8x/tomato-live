import type { Order } from "../types";
import { money } from "../utils";

export interface TimelineEntry {
  key: string;
  label: string;
  detail?: string;
  at?: string | null;
  state: "done" | "current" | "upcoming" | "error";
}

export function itemCount(order: Order): number {
  return (order.items ?? []).reduce((sum, item) => sum + (Number(item.qty) || 1), 0);
}

/** Ordered lifecycle events for the drawer timeline and the tracking activity feed. */
export function buildTimeline(order: Order): TimelineEntry[] {
  const paid = Boolean(order.paid || order.payment_status === "SUCCEEDED");
  const currency = order.currency || "USD";
  const entries: TimelineEntry[] = [];

  if (order.status === "CANCELLED") {
    entries.push({ key: "placed", label: "Order placed", at: order.created_at, state: "done", detail: `${money(order.total, currency)} · ${itemCount(order)} item(s)` });
    if (paid) entries.push({ key: "paid", label: "Payment confirmed", at: null, state: "done", detail: `${money(order.paid_amount ?? order.total, currency)} charged` });
    entries.push({
      key: "cancelled",
      label: "Order cancelled",
      at: order.cancelled_at,
      state: "error",
      detail: order.cancel_reason || "No reason provided",
    });
    return entries;
  }

  const acceptedDone = Boolean(order.accepted_at) || ["ACCEPTED", "READY", "PICKED_UP", "DELIVERED"].includes(order.status);
  const readyDone = Boolean(order.ready_at) || ["READY", "PICKED_UP", "DELIVERED"].includes(order.status);
  const assignedDone = Boolean(order.assigned_at) || Boolean(order.rider_id);
  const pickedDone = Boolean(order.picked_up_at) || ["PICKED_UP", "DELIVERED"].includes(order.status);
  const deliveredDone = order.status === "DELIVERED";
  const riderName = order.rider?.name || "Rider";

  const raw: Array<Omit<TimelineEntry, "state"> & { done: boolean }> = [
    {
      key: "placed",
      done: true,
      label: "Order placed",
      at: order.created_at,
      detail: `${money(order.total, currency)} · ${itemCount(order)} item(s)`,
    },
    {
      key: "paid",
      done: paid,
      label: paid ? "Payment confirmed" : "Awaiting payment",
      at: null,
      detail: paid
        ? `Signed webhook verified · ${money(order.paid_amount ?? order.total, currency)}`
        : "The restaurant can accept once payment succeeds",
    },
    {
      key: "accepted",
      done: acceptedDone,
      label: acceptedDone ? "Restaurant accepted" : "Restaurant acceptance",
      at: order.accepted_at,
    },
    {
      key: "ready",
      done: readyDone,
      label: readyDone ? "Order ready for pickup" : "Preparing your order",
      at: order.ready_at,
      detail:
        readyDone && order.surge && order.surge.multiplier > 1
          ? `${order.surge.multiplier}× surge locked · rider payout ${money(order.rider_payout, currency)}`
          : undefined,
    },
    {
      key: "assigned",
      done: assignedDone,
      label: assignedDone ? "Rider assigned" : "Matching a rider",
      at: order.assigned_at,
      detail: assignedDone
        ? `${riderName} accepted${order.batch_size && order.batch_size > 1 ? ` · batched route, stop ${order.route_sequence ?? 1} of ${order.batch_size}` : ""}`
        : readyDone
          ? "Dispatch offers go out to the nearest riders with free capacity"
          : undefined,
    },
    {
      key: "picked",
      done: pickedDone,
      label: pickedDone ? "Picked up" : "Pickup",
      at: order.picked_up_at,
      detail: pickedDone && order.batch_size && order.batch_size > 1 ? `Collected as part of a ${order.batch_size}-order batch` : undefined,
    },
    {
      key: "delivered",
      done: deliveredDone,
      label: deliveredDone ? "Delivered" : "Delivery",
      at: order.delivered_at,
    },
  ];

  let currentUsed = false;
  for (const step of raw) {
    let state: TimelineEntry["state"];
    if (step.done) state = "done";
    else if (!currentUsed) {
      state = "current";
      currentUsed = true;
    } else state = "upcoming";
    const { done: _done, ...rest } = step;
    entries.push({ ...rest, state });
  }
  return entries;
}

/** Next action buttons available to an admin for this order's current state. */
export function nextAdminAction(order: Order): { label: string; status?: string; kind: "pay" | "status" } | null {
  const paid = Boolean(order.paid || order.payment_status === "SUCCEEDED");
  switch (order.status) {
    case "PLACED":
      return paid ? { label: "Restaurant accepts", status: "ACCEPTED", kind: "status" } : { label: "Simulate payment", kind: "pay" };
    case "ACCEPTED":
      return { label: "Mark ready", status: "READY", kind: "status" };
    case "READY":
      return order.rider_id ? { label: "Mark picked up", status: "PICKED_UP", kind: "status" } : null;
    case "PICKED_UP":
      return { label: "Mark delivered", status: "DELIVERED", kind: "status" };
    default:
      return null;
  }
}
