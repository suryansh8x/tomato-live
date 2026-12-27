import type { TomatoCore } from "../core";
import { DEFAULT_NEAR, getConfig } from "../env";
import { ApiError } from "../lib/errors";
import { destinationPoint, geohash5 } from "../lib/geo";
import { newId } from "../lib/ids";
import { signJwt } from "../lib/jwt";
import { firstDefined, readLatLngObject, readNumber, type JsonObject } from "../lib/validate";
import type { Json } from "./orders";

export interface EvalActorsResult {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

function countField(body: JsonObject, keys: string[], field: string): number {
  return readNumber(body, keys, { min: 0, max: 1000, integer: true, default: 0, field })!;
}

/**
 * Test hook: creates riders, restaurants and customers around `near` and returns signed JWTs.
 * Restaurants and riders start exactly at `near`; customers get deterministic destinations
 * 1.6-3.0 km away so ETAs are non-zero and meaningful.
 */
export async function createEvalActors(core: TomatoCore, body: JsonObject): Promise<EvalActorsResult> {
  const cfg = getConfig(core.env);
  if (!cfg.enableEval) throw new ApiError(404, "EVAL_DISABLED", "Eval hooks are disabled on this deployment");

  const riderCount = countField(body, ["riders"], "riders");
  const restaurantCount = countField(body, ["restaurants"], "restaurants");
  const customerCount = countField(body, ["customers"], "customers");
  const capacity = readNumber(body, ["rider_capacity", "riderCapacity", "capacity"], {
    min: 1,
    max: 50,
    integer: true,
    default: 2,
    field: "rider_capacity",
  })!;

  let near = readLatLngObject(body.near, "near", false);
  if (!near) {
    const lat = firstDefined(body, ["lat", "latitude"]);
    const lng = firstDefined(body, ["lng", "lon", "longitude"]);
    if (lat !== undefined || lng !== undefined) near = readLatLngObject({ lat, lng }, "near", true)!;
    else near = { ...DEFAULT_NEAR };
  }

  const now = Date.now();
  const riderRows: Array<{ id: string; name: string }> = [];
  const restaurantRows: Array<{ id: string; name: string; lat: number; lng: number }> = [];
  const customerRows: Array<{ id: string; name: string; lat: number; lng: number }> = [];

  for (let i = 0; i < riderCount; i++) riderRows.push({ id: newId("rider"), name: `Rider ${i + 1}` });
  for (let i = 0; i < restaurantCount; i++) {
    restaurantRows.push({ id: newId("restaurant"), name: `Restaurant ${i + 1}`, lat: near.lat, lng: near.lng });
  }
  for (let i = 0; i < customerCount; i++) {
    const distanceMeters = 1600 + (i % 5) * 350;
    const bearing = ((i * 137.508) % 360) * (Math.PI / 180);
    const dest = destinationPoint(near, distanceMeters, bearing);
    customerRows.push({ id: newId("customer"), name: `Customer ${i + 1}`, lat: dest.lat, lng: dest.lng });
  }

  core.tx(() => {
    for (const r of riderRows) {
      core.exec(`INSERT INTO riders (id, name, capacity, created_at) VALUES (?, ?, ?, ?)`, r.id, r.name, capacity, now);
      core.exec(
        `INSERT INTO rider_locations (rider_id, lat, lng, geo_cell, last_seen) VALUES (?, ?, ?, ?, ?)`,
        r.id,
        near!.lat,
        near!.lng,
        geohash5(near!.lat, near!.lng),
        now,
      );
    }
    for (const r of restaurantRows) {
      core.exec(`INSERT INTO restaurants (id, name, lat, lng, created_at) VALUES (?, ?, ?, ?, ?)`, r.id, r.name, r.lat, r.lng, now);
    }
    for (const c of customerRows) {
      core.exec(`INSERT INTO customers (id, name, lat, lng, created_at) VALUES (?, ?, ?, ?, ?)`, c.id, c.name, c.lat, c.lng, now);
    }
  });

  const secret = cfg.jwtSecret;
  const [riders, restaurants, customers] = await Promise.all([
    Promise.all(
      riderRows.map(async (r) => ({
        id: r.id,
        token: await signJwt({ sub: r.id, role: "rider", name: r.name, typ: "access" }, secret),
        capacity,
      })),
    ),
    Promise.all(
      restaurantRows.map(async (r) => ({
        id: r.id,
        token: await signJwt({ sub: r.id, role: "restaurant", name: r.name, typ: "access" }, secret),
      })),
    ),
    Promise.all(
      customerRows.map(async (c) => ({
        id: c.id,
        token: await signJwt({ sub: c.id, role: "customer", name: c.name, typ: "access" }, secret),
      })),
    ),
  ]);

  const result: Json = { riders, restaurants, customers };
  return result as unknown as EvalActorsResult;
}
