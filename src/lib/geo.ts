export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_KM = 6371.0088;
const DEG = Math.PI / 180;
const BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";

/** Estimated time customers wait for a rider to be found when no rider is assigned yet. */
export const DISPATCH_WAIT_ESTIMATE_SECONDS = 120;

/** Pickup/doorstep handoff buffer so an active order never reports a zero ETA. */
export const HANDOFF_SECONDS = 60;

/** Great-circle distance in kilometres. */
export function haversineKm(a: LatLng, b: LatLng): number {
  const dLat = (b.lat - a.lat) * DEG;
  const dLng = (b.lng - a.lng) * DEG;
  const lat1 = a.lat * DEG;
  const lat2 = b.lat * DEG;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Standard geohash encoder (used for tests and arbitrary precision). */
export function geohashEncode(lat: number, lng: number, precision = 5): string {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let even = true;
  let bit = 0;
  let ch = 0;
  let out = "";
  const totalBits = precision * 5;
  while (out.length < precision) {
    if (even) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        ch = (ch << 1) | 1;
        lngMin = mid;
      } else {
        ch = ch << 1;
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch = (ch << 1) | 1;
        latMin = mid;
      } else {
        ch = ch << 1;
        latMax = mid;
      }
    }
    even = !even;
    bit++;
    if (bit === 5) {
      out += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  void totalBits;
  return out;
}

// Precision-5 geohash grid: 25 bits = 13 longitude bits + 12 latitude bits.
const P5_X_BITS = 13;
const P5_Y_BITS = 12;
const P5_X_CELLS = 1 << P5_X_BITS; // 8192 columns
const P5_Y_CELLS = 1 << P5_Y_BITS; // 4096 rows

function interleaveP5(x: number, y: number): number {
  let hash = 0;
  let xi = P5_X_BITS - 1;
  let yi = P5_Y_BITS - 1;
  for (let bit = 0; bit < P5_X_BITS + P5_Y_BITS; bit++) {
    hash <<= 1;
    if (bit % 2 === 0) {
      hash |= (x >> xi) & 1;
      xi--;
    } else {
      hash |= (y >> yi) & 1;
      yi--;
    }
  }
  return hash;
}

function p5HashFromIndices(x: number, y: number): string {
  const hash = interleaveP5(x, y);
  let out = "";
  for (let group = 0; group < 5; group++) {
    out += BASE32[(hash >>> (25 - 5 * (group + 1))) & 31];
  }
  return out;
}

/** Fast precision-5 geohash cell for an indexed location store. */
export function geohash5(lat: number, lng: number): string {
  const x = Math.min(P5_X_CELLS - 1, Math.max(0, Math.floor(((lng + 180) / 360) * P5_X_CELLS)));
  const y = Math.min(P5_Y_CELLS - 1, Math.max(0, Math.floor(((lat + 90) / 180) * P5_Y_CELLS)));
  return p5HashFromIndices(x, y);
}

/**
 * Geohash-5 cells covering the bounding box of a circle. The SQL query filters on this
 * indexed column, then callers apply exact haversine distance and radius.
 */
export function geohash5Cover(center: LatLng, radiusKm: number, maxCells = 256): string[] {
  const dLat = radiusKm / 110.574;
  const cos = Math.max(0.01, Math.cos(center.lat * DEG));
  const dLng = Math.min(180, radiusKm / (111.32 * cos));
  const south = Math.max(-90, center.lat - dLat);
  const north = Math.min(90, center.lat + dLat);
  const west = Math.max(-180, center.lng - dLng);
  const east = Math.min(180, center.lng + dLng);
  const x0 = Math.min(P5_X_CELLS - 1, Math.max(0, Math.floor(((west + 180) / 360) * P5_X_CELLS)));
  const x1 = Math.min(P5_X_CELLS - 1, Math.max(0, Math.floor(((east + 180) / 360) * P5_X_CELLS)));
  const y0 = Math.min(P5_Y_CELLS - 1, Math.max(0, Math.floor(((south + 90) / 180) * P5_Y_CELLS)));
  const y1 = Math.min(P5_Y_CELLS - 1, Math.max(0, Math.floor(((north + 90) / 180) * P5_Y_CELLS)));
  if ((x1 - x0 + 1) * (y1 - y0 + 1) > maxCells) {
    // Very high latitudes / huge radii: fall back to a latitude-range scan in SQL.
    return [];
  }
  const cells: string[] = [];
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) cells.push(p5HashFromIndices(x, y));
  }
  return cells;
}

/** Point at a distance (metres) and bearing (radians, clockwise from north) from origin. */
export function destinationPoint(origin: LatLng, distanceMeters: number, bearingRad: number): LatLng {
  const d = distanceMeters / 1000 / EARTH_RADIUS_KM;
  const lat1 = origin.lat * DEG;
  const lng1 = origin.lng * DEG;
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(bearingRad));
  const lng2 =
    lng1 + Math.atan2(Math.sin(bearingRad) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
  const lng = ((((lng2 / DEG + 180) % 360) + 360) % 360) - 180;
  return { lat: lat2 / DEG, lng };
}

export interface EtaResult {
  etaSeconds: number | null;
  distanceKm: number | null;
  phase: string;
}

export interface EtaInput {
  status: string;
  acceptedAt?: number | null;
  riderLocation?: LatLng | null;
  restaurant: LatLng;
  destination: LatLng;
  now: number;
  speedMps: number;
  prepSeconds: number;
  dispatchWaitSeconds?: number;
}

/**
 * Deterministic ETA used everywhere (orders, SSE, support):
 *   before assignment: prep / dispatch-wait allowance + restaurant -> customer;
 *   once assigned (READY or PICKED_UP): 60s handoff buffer + rider -> customer.
 * The assigned ETA is therefore continuous across pickup and falls as the rider
 * gets closer to the customer.
 */
export function estimateEta(input: EtaInput): EtaResult {
  const { status, restaurant, destination, now, speedMps, prepSeconds } = input;
  const speed = Math.max(0.1, speedMps);
  const restToDest = haversineKm(restaurant, destination);
  const travel = (km: number) => Math.round((km * 1000) / speed); // seconds

  if (status === "DELIVERED") return { etaSeconds: 0, distanceKm: 0, phase: "delivered" };
  if (status === "CANCELLED") return { etaSeconds: null, distanceKm: null, phase: "cancelled" };

  if (status === "PLACED") {
    return { etaSeconds: Math.round(prepSeconds + travel(restToDest)), distanceKm: round3(restToDest), phase: "preparing" };
  }
  if (status === "ACCEPTED") {
    const prepRemaining = input.acceptedAt
      ? Math.max(0, (input.acceptedAt + prepSeconds * 1000 - now) / 1000)
      : prepSeconds;
    return { etaSeconds: Math.round(prepRemaining + travel(restToDest)), distanceKm: round3(restToDest), phase: "preparing" };
  }
  if (status === "READY") {
    if (input.riderLocation) {
      // Assigned rider: ETA tracks remaining ride distance to the customer. This is
      // continuous across READY -> PICKED_UP and monotonic as the rider approaches.
      const toCustomer = haversineKm(input.riderLocation, destination);
      return { etaSeconds: HANDOFF_SECONDS + travel(toCustomer), distanceKm: round3(toCustomer), phase: "rider_to_customer" };
    }
    const wait = input.dispatchWaitSeconds ?? DISPATCH_WAIT_ESTIMATE_SECONDS;
    return { etaSeconds: Math.round(wait + travel(restToDest)), distanceKm: round3(restToDest), phase: "waiting_for_rider" };
  }
  if (status === "PICKED_UP") {
    if (input.riderLocation) {
      const toCustomer = haversineKm(input.riderLocation, destination);
      return { etaSeconds: HANDOFF_SECONDS + travel(toCustomer), distanceKm: round3(toCustomer), phase: "rider_to_customer" };
    }
    return { etaSeconds: HANDOFF_SECONDS + travel(restToDest), distanceKm: round3(restToDest), phase: "rider_to_customer" };
  }
  return { etaSeconds: null, distanceKm: null, phase: "unknown" };
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
