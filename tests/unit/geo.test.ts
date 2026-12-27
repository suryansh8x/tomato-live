import { describe, expect, it } from "vitest";
import { destinationPoint, estimateEta, geohash5, geohash5Cover, geohashEncode, haversineKm } from "../../src/lib/geo";

const CENTER = { lat: 12.9716, lng: 77.5946 };

describe("geohash location index", () => {
  it("matches the standard geohash encoder at precision 5", () => {
    expect(geohashEncode(57.64911, 10.40744, 11)).toBe("u4pruydqqvj");
    const samples = [
      CENTER,
      { lat: 0, lng: 0 },
      { lat: 37.7749, lng: -122.4194 },
      { lat: -33.8688, lng: 151.2093 },
      { lat: 51.5074, lng: -0.1278 },
      { lat: 12.9, lng: 77.6 },
      { lat: 13.05, lng: 77.45 },
    ];
    for (const p of samples) expect(geohash5(p.lat, p.lng)).toBe(geohashEncode(p.lat, p.lng, 5));
  });

  it("covers every cell intersecting a 10 km radius", () => {
    for (const radius of [1, 5, 10]) {
      const cells = new Set(geohash5Cover(CENTER, radius));
      expect(cells.size).toBeGreaterThan(0);
      for (let bearing = 0; bearing < 360; bearing += 15) {
        for (const fraction of [0.1, 0.5, 0.9, 0.99]) {
          const p = destinationPoint(CENTER, radius * 1000 * fraction, (bearing * Math.PI) / 180);
          expect(cells.has(geohash5(p.lat, p.lng))).toBe(true);
        }
      }
    }
  });

  it("returns an empty cover only when the bounding box is unreasonably large", () => {
    expect(geohash5Cover(CENTER, 5000, 10)).toEqual([]);
  });
});

describe("haversine", () => {
  it("is zero for the same point and symmetric", () => {
    expect(haversineKm(CENTER, CENTER)).toBe(0);
    const a = { lat: 12.9716, lng: 77.5946 };
    const b = { lat: 12.99, lng: 77.61 };
    expect(haversineKm(a, b)).toBeCloseTo(haversineKm(b, a), 10);
    expect(haversineKm(a, b)).toBeGreaterThan(2);
    expect(haversineKm(a, b)).toBeLessThan(3);
  });

  it("matches one degree of latitude (~111.2 km)", () => {
    expect(haversineKm({ lat: 0, lng: 0 }, { lat: 1, lng: 0 })).toBeCloseTo(111.195, 1);
  });
});

describe("ETA estimation", () => {
  const restaurant = { lat: 12.9716, lng: 77.5946 };
  const customer = { lat: 12.985989, lng: 77.5946 }; // ~1.6 km north
  const base = { restaurant, destination: customer, now: 1_000_000, speedMps: 7, prepSeconds: 600 };

  it("uses prep allowance before a rider is assigned and zero when delivered", () => {
    const placed = estimateEta({ ...base, status: "PLACED" });
    expect(placed.etaSeconds).toBeGreaterThan(800);
    expect(placed.phase).toBe("preparing");
    const delivered = estimateEta({ ...base, status: "DELIVERED" });
    expect(delivered.etaSeconds).toBe(0);
    expect(estimateEta({ ...base, status: "CANCELLED" }).etaSeconds).toBeNull();
  });

  it("counts rider -> restaurant -> customer while READY and assigned", () => {
    const atRestaurant = estimateEta({ ...base, status: "READY", riderLocation: restaurant });
    const farAway = estimateEta({ ...base, status: "READY", riderLocation: { lat: 13.02, lng: 77.62 } });
    expect(atRestaurant.etaSeconds).toBeGreaterThan(200);
    expect(farAway.etaSeconds!).toBeGreaterThan(atRestaurant.etaSeconds!);
    expect(farAway.distanceKm!).toBeGreaterThan(atRestaurant.distanceKm!);
  });

  it("decreases ETA as a rider moves toward the customer after pickup", () => {
    const customerFar = destinationPoint(restaurant, 3000, 0); // 3 km north
    const positions = [500, 1500, 2900].map((m) => destinationPoint(restaurant, m, 0));
    const etas = positions.map(
      (riderLocation) => estimateEta({ ...base, destination: customerFar, status: "PICKED_UP", riderLocation }).etaSeconds!,
    );
    expect(etas[0]).toBeGreaterThan(etas[1]);
    expect(etas[1]).toBeGreaterThan(etas[2]);
    expect(etas[2]).toBeGreaterThanOrEqual(0);
  });
});
