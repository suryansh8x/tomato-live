export interface Env {
  CORE: DurableObjectNamespace;
  CITY_ID?: string;
  ENABLE_EVAL?: string;
  JWT_SECRET?: string;
  PAYMENT_WEBHOOK_SECRET?: string;
  ADMIN_EMAIL?: string;
  ADMIN_PASSWORD?: string;
  DISPATCH_RADIUS_KM?: string;
  OFFER_TIMEOUT_SECONDS?: string;
  RIDER_OFFLINE_SECONDS?: string;
  RIDER_SPEED_MPS?: string;
  PREP_SECONDS?: string;
  PROMISED_DELIVERY_SECONDS?: string;
  ACCEPT_SLA_SECONDS?: string;
  DISPATCH_GRACE_SECONDS?: string;
  MAX_DISPATCH_RETRIES?: string;
  WEBHOOK_TOLERANCE_SECONDS?: string;
  ENABLE_SURGE?: string;
  SURGE_MAX_MULTIPLIER?: string;
  SURGE_WINDOW_SECONDS?: string;
  RATE_LIMIT_ENABLED?: string;
  DISPATCH_DEBOUNCE_MS?: string;
}

export interface Config {
  cityId: string;
  enableEval: boolean;
  jwtSecret: string;
  webhookSecret: string;
  adminEmail: string;
  adminPassword: string;
  dispatchRadiusKm: number;
  offerTimeoutMs: number;
  riderOfflineMs: number;
  riderSpeedMps: number;
  prepSeconds: number;
  promisedDeliverySeconds: number;
  acceptSlaSeconds: number;
  dispatchGraceSeconds: number;
  maxDispatchRetries: number;
  webhookToleranceSeconds: number;
  enableSurge: boolean;
  surgeMaxMultiplier: number;
  surgeWindowSeconds: number;
  rateLimitEnabled: boolean;
  dispatchDebounceMs: number;
}

export const DEFAULT_NEAR = { lat: 12.9716, lng: 77.5946 };

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function getConfig(env: Env): Config {
  return {
    cityId: env.CITY_ID || "default",
    enableEval: (env.ENABLE_EVAL || "true").toLowerCase() === "true",
    // Local development defaults; deployments override both secrets.
    jwtSecret: env.JWT_SECRET || "tomato-live-local-dev-jwt-secret-change-me",
    webhookSecret: env.PAYMENT_WEBHOOK_SECRET || "whsec_aiopen_r2_test",
    adminEmail: env.ADMIN_EMAIL || "admin@tomato.local",
    adminPassword: env.ADMIN_PASSWORD || "tomato-admin-demo",
    dispatchRadiusKm: num(env.DISPATCH_RADIUS_KM, 10),
    offerTimeoutMs: Math.max(1, num(env.OFFER_TIMEOUT_SECONDS, 30)) * 1000,
    riderOfflineMs: Math.max(1, num(env.RIDER_OFFLINE_SECONDS, 60)) * 1000,
    riderSpeedMps: Math.max(0.1, num(env.RIDER_SPEED_MPS, 7)),
    prepSeconds: Math.max(0, num(env.PREP_SECONDS, 600)),
    promisedDeliverySeconds: Math.max(60, num(env.PROMISED_DELIVERY_SECONDS, 2700)),
    acceptSlaSeconds: Math.max(1, num(env.ACCEPT_SLA_SECONDS, 120)),
    dispatchGraceSeconds: Math.max(1, num(env.DISPATCH_GRACE_SECONDS, 120)),
    maxDispatchRetries: Math.max(0, num(env.MAX_DISPATCH_RETRIES, 20)),
    webhookToleranceSeconds: Math.max(1, num(env.WEBHOOK_TOLERANCE_SECONDS, 300)),
    enableSurge: (env.ENABLE_SURGE || "true").toLowerCase() !== "false",
    surgeMaxMultiplier: Math.max(1, num(env.SURGE_MAX_MULTIPLIER, 3)),
    surgeWindowSeconds: Math.max(60, num(env.SURGE_WINDOW_SECONDS, 1800)),
    rateLimitEnabled: (env.RATE_LIMIT_ENABLED || "true").toLowerCase() !== "false",
    dispatchDebounceMs: Math.max(0, Math.min(2000, num(env.DISPATCH_DEBOUNCE_MS, 250))),
  };
}
