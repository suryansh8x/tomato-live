import { describe, expect, it } from "vitest";
import {
  ORDER_STATUSES,
  ORDER_TRANSITIONS,
  canTransition,
  decideStatusUpdate,
  type OrderStatus,
  type OrderStatusView,
} from "../../src/domain/state";

const restaurant = { sub: "rest_1", role: "restaurant" as const };
const customer = { sub: "cust_1", role: "customer" as const };
const otherCustomer = { sub: "cust_2", role: "customer" as const };
const rider = { sub: "rdr_1", role: "rider" as const };
const otherRider = { sub: "rdr_2", role: "rider" as const };
const admin = { sub: "admin", role: "admin" as const };

function order(overrides: Partial<OrderStatusView> = {}): OrderStatusView {
  return {
    status: "PLACED",
    customer_id: "cust_1",
    restaurant_id: "rest_1",
    rider_id: null,
    payment_status: "SUCCEEDED",
    ...overrides,
  };
}

describe("order state machine", () => {
  it("only allows the documented forward edges and cancellation", () => {
    const expected: Record<OrderStatus, OrderStatus[]> = {
      PLACED: ["ACCEPTED", "CANCELLED"],
      ACCEPTED: ["READY", "CANCELLED"],
      READY: ["PICKED_UP", "CANCELLED"],
      PICKED_UP: ["DELIVERED"],
      DELIVERED: [],
      CANCELLED: [],
    };
    for (const from of ORDER_STATUSES) {
      expect([...ORDER_TRANSITIONS[from]]).toEqual(expected[from]);
      for (const to of ORDER_STATUSES) {
        expect(canTransition(from, to)).toBe(expected[from].includes(to));
      }
    }
  });

  it("blocks ACCEPTED until payment succeeds", () => {
    const d = decideStatusUpdate(order({ payment_status: "PENDING" }), restaurant, "ACCEPTED");
    expect(d).toMatchObject({ ok: false, status: 409, code: "PAYMENT_REQUIRED" });
    expect(decideStatusUpdate(order(), restaurant, "ACCEPTED")).toEqual({ ok: true });
  });

  it("rejects illegal transitions even for the right role and admin", () => {
    expect(decideStatusUpdate(order(), restaurant, "READY")).toMatchObject({ ok: false, code: "ILLEGAL_TRANSITION" });
    expect(decideStatusUpdate(order(), restaurant, "ACCEPTED")).toEqual({ ok: true });
    expect(decideStatusUpdate(order({ status: "ACCEPTED" }), restaurant, "PICKED_UP")).toMatchObject({ ok: false, status: 403 });
    expect(decideStatusUpdate(order({ status: "PICKED_UP", rider_id: "rdr_1" }), rider, "PICKED_UP")).toMatchObject({
      ok: false,
      code: "ILLEGAL_TRANSITION",
    });
    expect(decideStatusUpdate(order({ status: "DELIVERED" }), admin, "CANCELLED")).toMatchObject({
      ok: false,
      code: "CANCELLATION_NOT_ALLOWED",
    });
    expect(decideStatusUpdate(order({ status: "PLACED" }), customer, "PLACED")).toMatchObject({ ok: false, status: 403 });
  });

  it("enforces role ownership for restaurant and rider steps", () => {
    expect(decideStatusUpdate(order(), otherCustomer, "ACCEPTED")).toMatchObject({ ok: false, status: 403 });
    expect(decideStatusUpdate(order({ restaurant_id: "rest_2" }), restaurant, "ACCEPTED")).toMatchObject({ ok: false, status: 403 });
    expect(decideStatusUpdate(order({ restaurant_id: "rest_2" }), admin, "ACCEPTED")).toEqual({ ok: true });
    const ready = order({ status: "READY", rider_id: "rdr_1" });
    expect(decideStatusUpdate(ready, restaurant, "PICKED_UP")).toMatchObject({ ok: false, status: 403 });
    expect(decideStatusUpdate(ready, otherRider, "PICKED_UP")).toMatchObject({ ok: false, status: 403 });
    expect(decideStatusUpdate(ready, rider, "PICKED_UP")).toEqual({ ok: true });
    const pickedUp = order({ status: "PICKED_UP", rider_id: "rdr_1" });
    expect(decideStatusUpdate(pickedUp, rider, "DELIVERED")).toEqual({ ok: true });
    expect(decideStatusUpdate(pickedUp, admin, "DELIVERED")).toEqual({ ok: true });
  });

  it("requires a rider before pickup or delivery", () => {
    expect(decideStatusUpdate(order({ status: "READY" }), admin, "PICKED_UP")).toMatchObject({
      ok: false,
      code: "RIDER_NOT_ASSIGNED",
    });
  });

  it("applies cancellation rules per role", () => {
    // Customer: only own PLACED order.
    expect(decideStatusUpdate(order(), customer, "CANCELLED")).toEqual({ ok: true });
    expect(decideStatusUpdate(order(), otherCustomer, "CANCELLED")).toMatchObject({ ok: false, status: 403 });
    expect(decideStatusUpdate(order({ status: "ACCEPTED" }), customer, "CANCELLED")).toMatchObject({
      ok: false,
      code: "CANCELLATION_NOT_ALLOWED",
    });
    // Restaurant: PLACED or ACCEPTED.
    expect(decideStatusUpdate(order(), restaurant, "CANCELLED")).toEqual({ ok: true });
    expect(decideStatusUpdate(order({ status: "ACCEPTED" }), restaurant, "CANCELLED")).toEqual({ ok: true });
    expect(decideStatusUpdate(order({ status: "READY" }), restaurant, "CANCELLED")).toMatchObject({
      ok: false,
      code: "CANCELLATION_NOT_ALLOWED",
    });
    // Admin: anything before pickup.
    expect(decideStatusUpdate(order({ status: "READY" }), admin, "CANCELLED")).toEqual({ ok: true });
    expect(decideStatusUpdate(order({ status: "PICKED_UP", rider_id: "rdr_1" }), admin, "CANCELLED")).toMatchObject({
      ok: false,
      code: "CANCELLATION_NOT_ALLOWED",
    });
    // Rider can never cancel.
    expect(decideStatusUpdate(order({ status: "READY", rider_id: "rdr_1" }), rider, "CANCELLED")).toMatchObject({ ok: false, status: 403 });
    // Terminal states.
    expect(decideStatusUpdate(order({ status: "CANCELLED" }), admin, "CANCELLED")).toMatchObject({ ok: false });
    expect(decideStatusUpdate(order({ status: "DELIVERED" }), admin, "ACCEPTED")).toMatchObject({ ok: false });
  });
});
