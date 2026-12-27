import { describe, expect, it } from "vitest";
import { normalizeCityId } from "../../src/lib/city";
import type { Claims } from "../../src/lib/jwt";
import { rateLimitRule } from "../../src/modules/ratelimit";
import { baseRiderPayout, quoteFromBase, surgeLevelForMultiplier, surgeMultiplierFromRatio } from "../../src/modules/surge";

const rider: Claims = { sub: "rdr_1", role: "rider", iat: 1, exp: 9999999999 };
const customer: Claims = { sub: "cust_1", role: "customer", iat: 1, exp: 9999999999 };

function base(multiplier = 1) {
  return {
    enabled: true,
    multiplier,
    level: surgeLevelForMultiplier(multiplier),
    demand_orders: 0,
    supply_slots: 1,
    ratio: null,
    radius_km: 10,
    window_seconds: 1800,
    max_multiplier: 3,
  };
}

describe("surge pricing and rider payouts", () => {
  it("steps the multiplier from local demand / free-slot ratio", () => {
    expect(surgeMultiplierFromRatio(0, 0)).toMatchObject({ multiplier: 1, level: "NORMAL", ratio: 0 });
    expect(surgeMultiplierFromRatio(5, 0)).toMatchObject({ multiplier: 3, level: "EXTREME", ratio: null });
    expect(surgeMultiplierFromRatio(1, 1)).toMatchObject({ multiplier: 1, level: "NORMAL", ratio: 1 });
    expect(surgeMultiplierFromRatio(3, 2)).toMatchObject({ multiplier: 1.25, level: "ELEVATED", ratio: 1.5 });
    expect(surgeMultiplierFromRatio(5, 2)).toMatchObject({ multiplier: 1.5, level: "HIGH", ratio: 2.5 });
    expect(surgeMultiplierFromRatio(4, 1)).toMatchObject({ multiplier: 2, level: "HIGH", ratio: 4 });
    expect(surgeMultiplierFromRatio(6, 1)).toMatchObject({ multiplier: 2.5, level: "EXTREME", ratio: 6 });
    expect(surgeMultiplierFromRatio(9, 1)).toMatchObject({ multiplier: 3, level: "EXTREME", ratio: 9 });
  });

  it("honors the configured multiplier ceiling", () => {
    expect(surgeMultiplierFromRatio(9, 1, 2)).toMatchObject({ multiplier: 2, level: "HIGH" });
    expect(surgeMultiplierFromRatio(2, 0, 1)).toMatchObject({ multiplier: 1, level: "NORMAL" });
    expect(surgeMultiplierFromRatio(3, 2, 1.1)).toMatchObject({ multiplier: 1.1, level: "NORMAL" });
  });

  it("derives surge fee, total with surge, rider bonus and queue priority", () => {
    expect(baseRiderPayout(5)).toBe(2);
    expect(baseRiderPayout(100)).toBe(20);
    const high = quoteFromBase(base(1.5), 100);
    expect(high).toMatchObject({
      base_rider_payout: 20,
      rider_payout: 30,
      surge_bonus: 10,
      fee: 50,
      total_with_surge: 150,
      priority: 30,
      level: "HIGH",
    });
    const low = quoteFromBase(base(1.25), 10);
    expect(low).toMatchObject({ base_rider_payout: 2, rider_payout: 2.5, surge_bonus: 0.5, fee: 2.5, total_with_surge: 12.5, priority: 2.5 });
    // Higher-order value wins queue priority even when its READY snapshot saw a slightly lower surge step.
    expect(quoteFromBase(base(1), 200).priority).toBeGreaterThan(quoteFromBase(base(1.5), 10).priority);
    expect(quoteFromBase(base(1), 0).fee).toBe(0);
  });
});

describe("multi-city id validation", () => {
  it("accepts and normalizes slug city ids", () => {
    expect(normalizeCityId("blr")).toBe("blr");
    expect(normalizeCityId("  BLR-Central_2 ")).toBe("blr-central_2");
    expect(normalizeCityId("a")).toBe("a");
  });

  it("rejects empty, oversized, path-like and unsupported city ids", () => {
    expect(normalizeCityId(null)).toBeNull();
    expect(normalizeCityId("")).toBeNull();
    expect(normalizeCityId("-bad")).toBeNull();
    expect(normalizeCityId("_bad")).toBeNull();
    expect(normalizeCityId("two words")).toBeNull();
    expect(normalizeCityId("a/b")).toBeNull();
    expect(normalizeCityId("münchen")).toBeNull();
    expect(normalizeCityId("a".repeat(33))).toBeNull();
    expect(normalizeCityId("a".repeat(32))).toBe("a".repeat(32));
  });
});

describe("rate limit rules", () => {
  it("keys login strictly by IP and buckets authenticated actors by role+subject", () => {
    const login = rateLimitRule("POST", "/api/auth/login", null, "1.2.3.4");
    expect(login).toMatchObject({ bucket: "login", identity: "ip:1.2.3.4", limit: 60, windowMs: 60000 });
    expect(rateLimitRule("POST", "/api/orders", customer, "1.2.3.4")).toMatchObject({
      bucket: "order_create",
      identity: "customer:cust_1",
      limit: 1200,
    });
    expect(rateLimitRule("POST", "/api/riders/rdr_1/location", rider, "1.2.3.4")).toMatchObject({
      bucket: "location_ping",
      identity: "rider:rdr_1",
      limit: 240,
    });
    expect(rateLimitRule("GET", "/api/riders/rdr_1/offers", rider, "1.2.3.4")).toMatchObject({ bucket: "offers_poll", limit: 1800 });
    expect(rateLimitRule("POST", "/api/riders/rdr_1/offers/off_1/accept", rider, "1.2.3.4")).toMatchObject({ bucket: "offer_action", limit: 300 });
    expect(rateLimitRule("POST", "/api/orders/ord_1/status", customer, "1.2.3.4")).toMatchObject({ bucket: "status_write", limit: 3000 });
    expect(rateLimitRule("POST", "/api/payments/webhook", null, "9.9.9.9")).toMatchObject({ bucket: "webhook", identity: "ip:9.9.9.9", limit: 3000 });
    expect(rateLimitRule("POST", "/api/support/ask", null, "9.9.9.9")).toMatchObject({ bucket: "support", identity: "ip:9.9.9.9", limit: 120 });
    expect(rateLimitRule("GET", "/api/surge", null, "9.9.9.9")).toMatchObject({ bucket: "surge_read", limit: 300 });
    expect(rateLimitRule("POST", "/api/eval/reset", null, "9.9.9.9")).toMatchObject({ bucket: "eval", limit: 600 });
  });
});
