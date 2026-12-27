import { describe, expect, it } from "vitest";
import { classifyDelay, classifyDelayText, delayReasonLabel, type DelayInput } from "../../src/domain/delay";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function base(overrides: Partial<DelayInput> = {}): DelayInput {
  return {
    status: "PLACED",
    payment_status: "PENDING",
    created_at: NOW,
    accepted_at: null,
    ready_at: null,
    assigned_at: null,
    picked_up_at: null,
    delivered_at: null,
    promised_at: NOW + 45 * MIN,
    eta_seconds: 1200,
    rider_id: null,
    rider_last_seen: null,
    offer_count: 0,
    pending_offer_expires_at: null,
    expired_offer_count: 0,
    online_riders_in_radius: null,
    radius_km: 10,
    now: NOW,
    prep_seconds: 600,
    accept_sla_seconds: 120,
    dispatch_grace_seconds: 120,
    rider_offline_ms: 60_000,
    offer_timeout_ms: 30_000,
    ...overrides,
  };
}

describe("classifyDelay", () => {
  it("flags unpaid PLACED orders as PAYMENT_PENDING without calling them late", () => {
    const c = classifyDelay(base({ now: NOW + 30_000 }));
    expect(c.primary_reason).toBe("PAYMENT_PENDING");
    expect(c.is_late).toBe(false);
    expect(c.at_risk).toBe(true);
    expect(c.labels).toContain("PAYMENT_PENDING");
  });

  it("detects a restaurant that has not accepted after the acceptance SLA", () => {
    const c = classifyDelay(base({ now: NOW + 5 * MIN, payment_status: "SUCCEEDED" }));
    expect(c.primary_reason).toBe("RESTAURANT_NOT_ACCEPTED");
    expect(c.is_late).toBe(true);
  });

  it("detects slow preparation and preparation in progress", () => {
    const accepted = { status: "ACCEPTED" as const, payment_status: "SUCCEEDED", accepted_at: NOW, eta_seconds: 900 };
    expect(classifyDelay(base({ ...accepted, now: NOW + MIN })).primary_reason).toBe("PREPARING");
    const slow = classifyDelay(base({ ...accepted, now: NOW + 11 * MIN }));
    expect(slow.primary_reason).toBe("PREPARATION_DELAY");
    expect(slow.at_risk).toBe(true);
  });

  it("classifies READY orders waiting on dispatch with real rider and offer facts", () => {
    const ready = {
      status: "READY" as const,
      payment_status: "SUCCEEDED",
      created_at: NOW - 20 * MIN,
      accepted_at: NOW - 15 * MIN,
      ready_at: NOW - 2 * MIN,
      eta_seconds: 600,
    };
    const noRiders = classifyDelay(base({ ...ready, online_riders_in_radius: 0 }));
    expect(noRiders.primary_reason).toBe("NO_RIDER_AVAILABLE");
    expect(noRiders.at_risk).toBe(true);
    expect(noRiders.explanation).toContain("No online rider");

    const pending = classifyDelay(
      base({
        ...ready,
        online_riders_in_radius: 3,
        offer_count: 1,
        pending_offer_expires_at: NOW + 12_000,
        now: NOW,
        ready_at: NOW - 30_000,
      }),
    );
    expect(pending.primary_reason).toBe("AWAITING_RIDER_RESPONSE");
    expect(pending.explanation).toContain("12s");

    const expired = classifyDelay(
      base({ ...ready, online_riders_in_radius: 3, offer_count: 1, expired_offer_count: 1 }),
    );
    expect(expired.primary_reason).toBe("RIDER_OFFER_TIMEOUT");
    expect(expired.is_late).toBe(true);
    expect(expired.explanation).toContain("30s");
  });

  it("treats a rider silent for more than 60 seconds as offline", () => {
    const ready = base({
      status: "READY",
      payment_status: "SUCCEEDED",
      accepted_at: NOW - 12 * MIN,
      ready_at: NOW - 5 * MIN,
      rider_id: "rdr_1",
      rider_last_seen: NOW - 75_000,
      eta_seconds: 300,
    });
    const c = classifyDelay(ready);
    expect(c.primary_reason).toBe("RIDER_OFFLINE");
    expect(c.at_risk).toBe(true);
    expect(c.explanation).toContain("75s");
  });

  it("distinguishes on-time, en-route and late delivery", () => {
    const picked = base({
      status: "PICKED_UP",
      payment_status: "SUCCEEDED",
      created_at: NOW - 25 * MIN,
      accepted_at: NOW - 20 * MIN,
      ready_at: NOW - 12 * MIN,
      assigned_at: NOW - 10 * MIN,
      picked_up_at: NOW - 8 * MIN,
      rider_id: "rdr_1",
      rider_last_seen: NOW - 5_000,
      eta_seconds: 600,
    });
    expect(classifyDelay(picked).primary_reason).toBe("ON_THE_WAY");
    const late = classifyDelay({ ...picked, eta_seconds: 50 * 60 });
    expect(late.primary_reason).toBe("RIDER_EN_ROUTE_LATE");
    expect(late.is_late).toBe(true);

    const delivered = base({
      status: "DELIVERED",
      payment_status: "SUCCEEDED",
      created_at: NOW - 60 * MIN,
      accepted_at: NOW - 58 * MIN,
      ready_at: NOW - 40 * MIN,
      assigned_at: NOW - 38 * MIN,
      picked_up_at: NOW - 36 * MIN,
      delivered_at: NOW - 20 * MIN,
      promised_at: NOW - 25 * MIN,
      now: NOW,
    });
    const lateDelivered = classifyDelay(delivered);
    expect(lateDelivered.primary_reason).toBe("LATE_DUE_TO_PREPARATION");
    expect(lateDelivered.is_late).toBe(true);
    expect(lateDelivered.minutes_past_due).toBe(5);
    expect(lateDelivered.labels).toContain("DELIVERED_LATE");

    const onTime = classifyDelay({ ...delivered, delivered_at: NOW - 20 * MIN, promised_at: NOW - 15 * MIN });
    expect(onTime.primary_reason).toBe("DELIVERED_ON_TIME");
    expect(onTime.is_late).toBe(false);
  });

  it("returns a human-readable label for every reason code it emits", () => {
    for (const reason of [
      "NO_RIDER_AVAILABLE",
      "RIDER_OFFER_TIMEOUT",
      "PAYMENT_PENDING",
      "RIDER_EN_ROUTE_LATE",
      "LATE_DUE_TO_PREPARATION",
    ]) {
      expect(delayReasonLabel(reason)).not.toBe(reason);
    }
  });
});

describe("classifyDelayText", () => {
  it("classifies common ops delay notes", () => {
    expect(classifyDelayText("Rider stuck in heavy traffic near the bridge").category).toBe("TRAFFIC");
    expect(classifyDelayText("Restaurant kitchen is out of stock and prep is slow").category).toBe("RESTAURANT_PREP");
    expect(classifyDelayText("No rider available in the area").category).toBe("NO_RIDER_AVAILABLE");
    expect(classifyDelayText("Customer address gate is hard to find").category).toBe("ADDRESS_ISSUE");
    expect(classifyDelayText("Heavy rain and storm").category).toBe("WEATHER");
    expect(classifyDelayText("something completely unexplained").category).toBe("UNKNOWN");
  });
});
