import type { TomatoCore } from "../core";

/** Insert or pull forward the single pending dispatch job for an order. */
export function enqueueDispatch(
  core: TomatoCore,
  orderId: string,
  availableAt: number,
  attempts = 0,
  now = Date.now(),
): void {
  core.exec(
    `INSERT INTO jobs (type, order_id, available_at, attempts, created_at)
     VALUES ('dispatch_order', ?, ?, ?, ?)
     ON CONFLICT(type, order_id) DO UPDATE SET
       available_at = MIN(jobs.available_at, excluded.available_at),
       attempts = MIN(jobs.attempts, excluded.attempts)`,
    orderId,
    availableAt,
    attempts,
    now,
  );
}

export function removeJobsForOrder(core: TomatoCore, orderId: string): void {
  core.exec(`DELETE FROM jobs WHERE order_id = ?`, orderId);
}

/**
 * Re-enqueue READY orders that are waiting for a rider. Called when a rider comes
 * online or frees capacity, and after offers expire. Actual assignment still happens
 * asynchronously in the alarm-driven worker.
 */
export function enqueueWaitingOrders(core: TomatoCore, now = Date.now(), limit = 500): number {
  const rows = core.all<{ id: string }>(
    `SELECT o.id FROM orders o
     WHERE o.status = 'READY' AND o.rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING' AND f.expires_at > ?
       )
     ORDER BY o.created_at ASC LIMIT ?`,
    now,
    limit,
  );
  for (const row of rows) enqueueDispatch(core, row.id, now, 0, now);
  return rows.length;
}

export function retryDelayMs(attempts: number): number {
  // 2s, 4s, 8s, 16s, then 30s (attempts starts at 1 for the first retry).
  return Math.min(30000, 2000 * 2 ** Math.max(0, Math.min(attempts - 1, 4)));
}
