import type { Role } from "../lib/jwt";

export const ORDER_STATUSES = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

export interface StatusActor {
  sub: string;
  role: Role;
}

export interface OrderStatusView {
  status: OrderStatus;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  payment_status: string;
}

export type Denial = { ok: false; status: number; code: string; message: string };
export type Decision = { ok: true } | Denial;

export function isOrderStatus(value: string): value is OrderStatus {
  return (ORDER_STATUSES as readonly string[]).includes(value);
}

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_TRANSITIONS[from].includes(to);
}

/**
 * Single source of truth for POST /api/orders/:id/status. Checks role/ownership first,
 * then the state machine, then stage preconditions (payment, assigned rider).
 */
export function decideStatusUpdate(order: OrderStatusView, actor: StatusActor, target: OrderStatus): Decision {
  const from = order.status;
  const forbidden = (): Denial => ({
    ok: false,
    status: 403,
    code: "FORBIDDEN",
    message: `Role '${actor.role}' may not set status ${target} on this order`,
  });
  const illegal = (): Denial => ({
    ok: false,
    status: 409,
    code: "ILLEGAL_TRANSITION",
    message: `Cannot transition order from ${from} to ${target}`,
  });
  const cannotCancel = (): Denial => ({
    ok: false,
    status: 409,
    code: "CANCELLATION_NOT_ALLOWED",
    message: `Order cannot be cancelled once it is ${from}`,
  });

  if (target === "CANCELLED") {
    if (actor.role === "admin") {
      if (from === "PICKED_UP" || from === "DELIVERED" || from === "CANCELLED") return cannotCancel();
      return { ok: true };
    }
    if (actor.role === "customer") {
      if (order.customer_id !== actor.sub) return forbidden();
      if (from !== "PLACED") return cannotCancel();
      return { ok: true };
    }
    if (actor.role === "restaurant") {
      if (order.restaurant_id !== actor.sub) return forbidden();
      if (from !== "PLACED" && from !== "ACCEPTED") return cannotCancel();
      return { ok: true };
    }
    return forbidden();
  }

  // Non-cancellation transitions.
  if (target === "ACCEPTED" || target === "READY") {
    if (actor.role !== "admin" && !(actor.role === "restaurant" && actor.sub === order.restaurant_id)) {
      return forbidden();
    }
  } else if (target === "PICKED_UP" || target === "DELIVERED") {
    if (actor.role !== "admin" && !(actor.role === "rider" && order.rider_id === actor.sub)) {
      return forbidden();
    }
  } else {
    return forbidden();
  }

  if (!canTransition(from, target)) return illegal();

  if (target === "ACCEPTED" && order.payment_status !== "SUCCEEDED") {
    return {
      ok: false,
      status: 409,
      code: "PAYMENT_REQUIRED",
      message: "Payment must succeed before the restaurant can accept this order",
    };
  }
  if (target === "PICKED_UP" && !order.rider_id) {
    return { ok: false, status: 409, code: "RIDER_NOT_ASSIGNED", message: "A rider must accept the order before pickup" };
  }
  if (target === "DELIVERED" && !order.rider_id) {
    return { ok: false, status: 409, code: "RIDER_NOT_ASSIGNED", message: "A rider must be assigned before delivery" };
  }
  return { ok: true };
}
