import type { TomatoCore } from "../core";
import { getConfig } from "../env";
import { computeSurge, quoteFromBase } from "./surge";

/** Insert or pull forward the single pending dispatch job for an order. */
export function enqueueDispatch(
  core: TomatoCore,
  orderId: string,
  availableAt: number,
  attempts = 0,
  now = Date.now(),
  priority = 1,
): void {
  core.exec(
    `INSERT INTO jobs (type, order_id, available_at, attempts, priority, created_at)
     VALUES ('dispatch_order', ?, ?, ?, ?, ?)
     ON CONFLICT(type, order_id) DO UPDATE SET
       available_at = MIN(jobs.available_at, excluded.available_at),
       attempts = MIN(jobs.attempts, excluded.attempts),
       priority = MAX(jobs.priority, excluded.priority)`,
    orderId,
    availableAt,
    attempts,
    priority,
    now,
  );
}

/**
 * READY-phase queueing with a short coalescing window. The first READY order opens a
 * window (now + debounceMs); READY orders arriving inside it share the same deadline, so
 * the alarm worker's priority ordering (surge-adjusted payout) decides fairly between
 * them instead of whichever HTTP request happened to arrive a few microseconds earlier.
 */
export function enqueueReadyDispatch(
  core: TomatoCore,
  orderId: string,
  now: number,
  priority: number,
  debounceMs: number,
): number {
  let deadline = now + debounceMs;
  if (debounceMs > 0) {
    const pending = core.first<{ at: number | null }>(
      `SELECT MIN(available_at) AS at FROM jobs WHERE type = 'dispatch_order' AND available_at > ? AND available_at <= ?`,
      now,
      now + debounceMs,
    );
    if (pending && typeof pending.at === "number") deadline = Math.min(deadline, pending.at);
  }
  enqueueDispatch(core, orderId, deadline, 0, now, priority);
  return deadline;
}

export function removeJobsForOrder(core: TomatoCore, orderId: string): void {
  core.exec(`DELETE FROM jobs WHERE order_id = ?`, orderId);
}

interface WaitingOrderRow {
  id: string;
  total: number;
  restaurant_id: string;
  rest_lat: number;
  rest_lng: number;
}

/**
 * Re-enqueue READY orders that are waiting for a rider. Called when a rider comes
 * online or frees capacity, and after offers expire. Actual assignment still happens
 * asynchronously in the alarm-driven worker. Job priority is the order's surge-adjusted
 * rider payout, so scarce capacity is offered to higher-surge/higher-payout orders first.
 */
export function enqueueWaitingOrders(core: TomatoCore, now = Date.now(), limit = 500): number {
  const rows = core.all<WaitingOrderRow>(
    `SELECT o.id, o.total, o.restaurant_id, r.lat AS rest_lat, r.lng AS rest_lng
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.status = 'READY' AND o.rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING' AND f.expires_at > ?
       )
     ORDER BY o.created_at ASC LIMIT ?`,
    now,
    limit,
  );
  const cfg = getConfig(core.env);
  const surgeCache = new Map<string, ReturnType<typeof computeSurge>>();
  for (const row of rows) {
    const cacheKey = `${row.restaurant_id}:${row.rest_lat}:${row.rest_lng}`;
    let base = surgeCache.get(cacheKey);
    if (!base) {
      base = computeSurge(core, { lat: row.rest_lat, lng: row.rest_lng }, cfg.dispatchRadiusKm, now);
      surgeCache.set(cacheKey, base);
    }
    const quote = quoteFromBase(base, row.total);
    enqueueDispatch(core, row.id, now, 0, now, quote.priority);
  }
  return rows.length;
}

export function retryDelayMs(attempts: number): number {
  // 2s, 4s, 8s, 16s, then 30s (attempts starts at 1 for the first retry).
  return Math.min(30000, 2000 * 2 ** Math.max(0, Math.min(attempts - 1, 4)));
}
