import type { TomatoCore } from "../core";
import { getConfig } from "../env";
import { haversineKm, type LatLng } from "../lib/geo";
import { nearestOnlineRiders } from "./candidates";

export type SurgeLevel = "NORMAL" | "ELEVATED" | "HIGH" | "EXTREME";

export interface SurgeBase {
  enabled: boolean;
  multiplier: number;
  level: SurgeLevel;
  demand_orders: number;
  supply_slots: number;
  ratio: number | null;
  radius_km: number;
  window_seconds: number;
  max_multiplier: number;
}

export interface SurgeQuote extends SurgeBase {
  total: number;
  fee: number;
  total_with_surge: number;
  base_rider_payout: number;
  rider_payout: number;
  surge_bonus: number;
  /** Queue priority: surge-adjusted rider payout. Higher payout orders dispatch first. */
  priority: number;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Base rider payout before surge: max(2.00, 20% of order total). */
export function baseRiderPayout(total: number): number {
  return round2(Math.max(2, Math.max(0, total) * 0.2));
}

export function surgeLevelForMultiplier(multiplier: number): SurgeLevel {
  if (multiplier < 1.25) return "NORMAL";
  if (multiplier < 1.5) return "ELEVATED";
  if (multiplier < 2.5) return "HIGH";
  return "EXTREME";
}

/**
 * Step function from local demand / free-capacity ratio. Ordered supply-demand steps are
 * capped by maxMultiplier so operators can tune the ceiling without changing thresholds.
 */
export function surgeMultiplierFromRatio(
  demand: number,
  supplySlots: number,
  maxMultiplier = 3,
): { multiplier: number; level: SurgeLevel; ratio: number | null } {
  const cap = Math.max(1, maxMultiplier);
  const d = Math.max(0, demand);
  const s = Math.max(0, supplySlots);
  if (d === 0) return { multiplier: 1, level: "NORMAL", ratio: 0 };
  if (s === 0) {
    const multiplier = round2(cap);
    return { multiplier, level: surgeLevelForMultiplier(multiplier), ratio: null };
  }
  const ratio = Math.round((d / s) * 100) / 100;
  let step: number;
  if (ratio < 1.5) step = 1;
  else if (ratio < 2.5) step = 1.25;
  else if (ratio < 4) step = 1.5;
  else if (ratio < 6) step = 2;
  else if (ratio < 9) step = 2.5;
  else step = 3;
  const multiplier = round2(Math.min(step, cap));
  return { multiplier, level: surgeLevelForMultiplier(multiplier), ratio };
}

/**
 * Live surge for an area: paid, unassigned orders in the surge window divided by free
 * rider slots (online and inside the radius) at the same moment.
 */
export function computeSurge(core: TomatoCore, center: LatLng, radiusKm: number, now = Date.now()): SurgeBase {
  const cfg = getConfig(core.env);
  const cutoff = now - cfg.surgeWindowSeconds * 1000;
  const openOrders = core.all<{ lat: number; lng: number }>(
    `SELECT r.lat AS lat, r.lng AS lng
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.status IN ('PLACED', 'ACCEPTED', 'READY')
       AND o.rider_id IS NULL AND o.payment_status = 'SUCCEEDED' AND o.created_at >= ?`,
    cutoff,
  );
  let demand = 0;
  for (const row of openOrders) {
    if (haversineKm(center, { lat: row.lat, lng: row.lng }) <= radiusKm + 1e-9) demand++;
  }
  const online = nearestOnlineRiders(core, center, radiusKm, now, { requireCapacity: false, limit: 1000 });
  let supply = 0;
  for (const rider of online) supply += Math.max(0, rider.free_slots);

  const step = surgeMultiplierFromRatio(demand, supply, cfg.surgeMaxMultiplier);
  const enabled = cfg.enableSurge;
  return {
    enabled,
    multiplier: enabled ? step.multiplier : 1,
    level: enabled ? step.level : "NORMAL",
    demand_orders: demand,
    supply_slots: supply,
    ratio: step.ratio,
    radius_km: radiusKm,
    window_seconds: cfg.surgeWindowSeconds,
    max_multiplier: cfg.surgeMaxMultiplier,
  };
}

export function quoteFromBase(base: SurgeBase, total: number): SurgeQuote {
  const normalizedTotal = round2(Math.max(0, Number.isFinite(total) ? total : 0));
  const basePayout = baseRiderPayout(normalizedTotal);
  const riderPayout = round2(basePayout * base.multiplier);
  const fee = round2(normalizedTotal * (base.multiplier - 1));
  return {
    ...base,
    total: normalizedTotal,
    fee,
    total_with_surge: round2(normalizedTotal + fee),
    base_rider_payout: basePayout,
    rider_payout: riderPayout,
    surge_bonus: round2(riderPayout - basePayout),
    priority: riderPayout,
  };
}

export function surgeQuote(core: TomatoCore, center: LatLng, radiusKm: number, now: number, total: number): SurgeQuote {
  return quoteFromBase(computeSurge(core, center, radiusKm, now), total);
}
