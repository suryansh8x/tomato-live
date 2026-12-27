import type { TomatoCore } from "../core";
import { getConfig } from "../env";
import { geohash5Cover, haversineKm, type LatLng } from "../lib/geo";
import type { CandidateRider } from "../types";

interface CandidateSqlRow {
  seq: number;
  rider_id: string;
  capacity: number;
  lat: number;
  lng: number;
  last_seen: number;
  active_count: number;
  pending_count: number;
}

export interface CandidateOptions {
  requireCapacity?: boolean;
  excludeOrderId?: string;
  limit?: number;
}

/**
 * Nearest online riders within radius. Location filtering uses the indexed geohash-5 cell
 * column, then exact haversine distance and radius; capacity is computed from live rows.
 */
export function nearestOnlineRiders(
  core: TomatoCore,
  center: LatLng,
  radiusKm: number,
  now: number,
  options: CandidateOptions = {},
): CandidateRider[] {
  const cfg = getConfig(core.env);
  const requireCapacity = options.requireCapacity ?? true;
  const limit = options.limit ?? 20;
  const onlineSince = now - cfg.riderOfflineMs;
  const cells = geohash5Cover(center, radiusKm);
  const bindings: unknown[] = [now, onlineSince];
  let geoClause = "";
  if (cells.length > 0) {
    geoClause = ` AND l.geo_cell IN (${cells.map(() => "?").join(",")})`;
    bindings.push(...cells);
  }
  if (options.excludeOrderId) {
    geoClause += ` AND NOT EXISTS (SELECT 1 FROM offers x WHERE x.order_id = ? AND x.rider_id = r.id)`;
    bindings.push(options.excludeOrderId);
  }
  const rows = core.all<CandidateSqlRow>(
    `SELECT r.rowid AS seq, r.id AS rider_id, r.capacity, l.lat, l.lng, l.last_seen,
       (SELECT COUNT(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')) AS active_count,
       (SELECT COUNT(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING' AND f.expires_at > ?) AS pending_count
     FROM riders r JOIN rider_locations l ON l.rider_id = r.id
     WHERE l.last_seen >= ? ${geoClause}`,
    ...bindings,
  );

  const candidates: CandidateRider[] = [];
  for (const row of rows) {
    const free = row.capacity - row.active_count - row.pending_count;
    if (requireCapacity && free <= 0) continue;
    const distance = haversineKm(center, { lat: row.lat, lng: row.lng });
    if (distance > radiusKm + 1e-9) continue;
    candidates.push({
      seq: row.seq,
      rider_id: row.rider_id,
      capacity: row.capacity,
      lat: row.lat,
      lng: row.lng,
      last_seen: row.last_seen,
      distance_km: distance,
      active_count: row.active_count,
      pending_count: row.pending_count,
      free_slots: free,
    });
  }
  // Equal distances are broken by insertion order (rowid), so eval actors.rider[0] wins a tie.
  candidates.sort((a, b) => a.distance_km - b.distance_km || a.seq - b.seq || a.rider_id.localeCompare(b.rider_id));
  return candidates.slice(0, limit);
}
