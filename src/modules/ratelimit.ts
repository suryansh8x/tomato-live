import type { TomatoCore } from "../core";
import { getConfig } from "../env";
import type { Claims } from "../lib/jwt";

export interface RateLimitRule {
  bucket: string;
  identity: string;
  limit: number;
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  bucket: string;
  limit: number;
  used: number;
  remaining: number;
  resetAt: number;
}

function actorIdentity(claims: Claims | null, ip: string): string {
  return claims ? `${claims.role}:${claims.sub}` : `ip:${ip}`;
}

/**
 * Route-aware limits. Generous per-actor ceilings keep 100-rider/300-order simulations
 * flowing while stopping brute-force login, polling loops and abusive single actors.
 */
export function rateLimitRule(method: string, pathname: string, claims: Claims | null, ip: string): RateLimitRule {
  const actor = actorIdentity(claims, ip);
  const normalized = pathname.replace(/\/+$/, "") || "/";

  if (normalized === "/api/auth/login" && method === "POST") {
    return { bucket: "login", identity: `ip:${ip}`, limit: 60, windowMs: 60_000 };
  }
  if (normalized.startsWith("/api/eval/")) {
    return { bucket: "eval", identity: `ip:${ip}`, limit: 600, windowMs: 60_000 };
  }
  if (normalized === "/api/payments/webhook") {
    return { bucket: "webhook", identity: `ip:${ip}`, limit: 3000, windowMs: 60_000 };
  }
  if (normalized === "/api/support/ask") {
    return { bucket: "support", identity: actor, limit: 120, windowMs: 60_000 };
  }
  if (normalized === "/api/surge") {
    return { bucket: "surge_read", identity: `ip:${ip}`, limit: 300, windowMs: 60_000 };
  }
  if (normalized === "/api/orders" && method === "POST") {
    return { bucket: "order_create", identity: actor, limit: 1200, windowMs: 60_000 };
  }
  if (/^\/api\/riders\/[^/]+\/location$/.test(normalized) && method === "POST") {
    return { bucket: "location_ping", identity: actor, limit: 240, windowMs: 60_000 };
  }
  if (/^\/api\/riders\/[^/]+\/offers$/.test(normalized) && method === "GET") {
    return { bucket: "offers_poll", identity: actor, limit: 1800, windowMs: 60_000 };
  }
  if (/^\/api\/riders\/[^/]+\/offers\/[^/]+\/(accept|decline|reject)$/.test(normalized)) {
    return { bucket: "offer_action", identity: actor, limit: 300, windowMs: 60_000 };
  }
  if (/^\/api\/riders\/[^/]+\/batches\/[^/]+\/accept$/.test(normalized)) {
    return { bucket: "offer_action", identity: actor, limit: 300, windowMs: 60_000 };
  }
  if (/^\/api\/orders\/[^/]+\/(status|cancel)$/.test(normalized)) {
    return { bucket: "status_write", identity: actor, limit: 3000, windowMs: 60_000 };
  }
  if (/^\/api\/orders\/[^/]+\/track$/.test(normalized)) {
    return { bucket: "track_connect", identity: actor, limit: 240, windowMs: 60_000 };
  }
  if (normalized.startsWith("/api/ops/")) {
    return { bucket: "ops", identity: actor, limit: 600, windowMs: 60_000 };
  }
  if (method === "GET") {
    return { bucket: "read", identity: actor, limit: 1800, windowMs: 60_000 };
  }
  return { bucket: "write", identity: actor, limit: 600, windowMs: 60_000 };
}

/**
 * Atomic fixed-window counter in the city DO's SQLite store. A single UPSERT ... RETURNING
 * increments and reads the count, so parallel requests cannot lose increments.
 */
export function consumeRateLimit(core: TomatoCore, rule: RateLimitRule, now = Date.now()): RateLimitResult {
  const cfg = getConfig(core.env);
  const windowStart = Math.floor(now / rule.windowMs) * rule.windowMs;
  const resetAt = windowStart + rule.windowMs;
  if (!cfg.rateLimitEnabled) {
    return { allowed: true, bucket: rule.bucket, limit: rule.limit, used: 0, remaining: rule.limit, resetAt };
  }
  const key = `${rule.bucket}:${rule.identity}`;
  const row = core.first<{ count: number; window_start: number }>(
    `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.count + 1 ELSE 1 END,
       window_start = excluded.window_start
     RETURNING count, window_start`,
    key,
    windowStart,
  )!;
  // Occasional lazy cleanup keeps the table bounded without a background timer.
  if (row.count === 1 && Math.floor(now / 1000) % 97 === 0) {
    core.exec(`DELETE FROM rate_limits WHERE window_start < ?`, windowStart - 5 * 60_000);
  }
  const used = Number(row.count);
  const remaining = Math.max(0, rule.limit - used);
  return { allowed: used <= rule.limit, bucket: rule.bucket, limit: rule.limit, used, remaining, resetAt };
}
