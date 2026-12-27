import type {
  Actors,
  CitySummary,
  DelaysResponse,
  DispatchStats,
  LatLng,
  Offer,
  Order,
  OrderStatus,
  RiderStatus,
  SupportAnswer,
  SurgeResponse,
  TrackingEvent,
} from "./types";

/** Documented test secret from the backend contract; used only by the demo payment simulator. */
export const WEBHOOK_SECRET = "whsec_aiopen_r2_test";
export const DEMO_ADMIN_EMAIL = "admin@tomato.local";
export const DEMO_ADMIN_PASSWORD = "tomato-admin-demo";

export class ApiError extends Error {
  status: number;
  code: string;
  details: unknown;
  retryAfter?: number;

  constructor(status: number, code: string, message: string, details?: unknown, retryAfter?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

/** Human-friendly error text for common backend failure modes. */
export function friendlyError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 500 || err.code === "INTERNAL_ERROR") {
      return "The city shard is unavailable right now. On Cloudflare's free plan this usually means the Workers Free daily quota for Durable Objects is used up — it resets at 00:00 UTC and no redeploy is needed.";
    }
    if (err.status === 429 || err.code === "RATE_LIMITED") {
      return `Rate limited — try again in ${err.retryAfter ?? 60}s.`;
    }
    return err.message;
  }
  return err instanceof Error ? err.message : "Unexpected error";
}

let serverClockOffsetMs = 0;

/**
 * Current time according to the backend's clock. Cloudflare edge clocks and the browser clock
 * can differ by tens of seconds, so anything compared with server timestamps (offer expiry,
 * ETA, "last push") uses this instead of Date.now().
 */
export function serverNow(): number {
  return Date.now() + serverClockOffsetMs;
}

export function clockOffsetMs(): number {
  return serverClockOffsetMs;
}

function syncClockFromResponse(res: Response, sentAt: number): void {
  const header = res.headers.get("date");
  if (!header) return;
  const server = Date.parse(header);
  if (!Number.isFinite(server)) return;
  const received = Date.now();
  const sample = server - (sentAt + received) / 2;
  if (Math.abs(sample) > 5 * 60_000) return;
  serverClockOffsetMs = sample;
}

export function isAbortError(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { name?: string }).name === "AbortError";
}

interface RequestOptions {
  city?: string;
  token?: string | null;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json", ...(opts.headers ?? {}) };
  if (opts.city) headers["X-City-Id"] = opts.city;
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
    headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["Content-Type"] = "application/json";
  }
  let res: Response;
  const sentAt = Date.now();
  try {
    res = await fetch(path, { method, headers, body, signal: opts.signal, cache: "no-store" });
  } catch (err) {
    if (isAbortError(err)) throw err;
    throw new ApiError(0, "NETWORK_ERROR", "Cannot reach the Tomato Live API. Check your connection and try again.");
  }
  syncClockFromResponse(res, sentAt);
  const text = await res.text();
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (!res.ok) {
    type ErrorPayload = {
      error?: { code?: string; message?: string; details?: unknown };
      code?: string;
      message?: string;
      details?: unknown;
    };
    const payload = (json ?? {}) as ErrorPayload;
    const err: { code?: string; message?: string; details?: unknown } = payload.error ?? payload;
    const retryHeader = Number(res.headers.get("Retry-After"));
    const retryDetails = Number((err.details as { retry_after_seconds?: number } | undefined)?.retry_after_seconds);
    const retryAfter = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : Number.isFinite(retryDetails) ? retryDetails : 0;
    throw new ApiError(res.status, err.code || `HTTP_${res.status}`, err.message || `Request failed (${res.status})`, err.details, retryAfter > 0 ? retryAfter : undefined);
  }
  return json as T;
}

// ---------- Auth / health ----------

export function loginAdmin(email: string, password: string, city?: string) {
  return request<{ token: string; role: string; id: string; expires_in: number }>("POST", "/api/auth/login", {
    city,
    body: { email, password },
  });
}

export function fetchHealth() {
  return request<{ status: string; service: string; time: string; version: string }>("GET", "/health");
}

// ---------- Eval actors ----------

export interface EvalActorRequest {
  riders?: number;
  restaurants?: number;
  customers?: number;
  rider_capacity?: number;
  near?: LatLng;
}

export function createEvalActors(city: string, body: EvalActorRequest) {
  return request<Actors>("POST", "/api/eval/actors", { city, body });
}

export function resetCity(city: string) {
  return request<{ ok: boolean; reset: boolean }>("POST", "/api/eval/reset", { city, body: {} });
}

// ---------- Surge / city ----------

export function fetchSurge(city: string, opts: { lat?: number; lng?: number; total?: number; radius_km?: number } = {}) {
  return request<SurgeResponse>("GET", `/api/surge${qs(opts)}`, { city });
}

export function fetchCitySummary(city: string) {
  return request<CitySummary>("GET", `/api/cities/${encodeURIComponent(city)}/summary`);
}

// ---------- Orders ----------

export function createOrder(
  city: string,
  token: string,
  body: Record<string, unknown>,
  idempotencyKey: string,
) {
  return request<Order>("POST", "/api/orders", {
    city,
    token,
    body,
    headers: { "Idempotency-Key": idempotencyKey },
  });
}

export function fetchOrders(city: string, token: string, opts: { status?: string; limit?: number } = {}) {
  return request<{ orders: Order[]; count: number }>("GET", `/api/orders${qs({ status: opts.status, limit: opts.limit })}`, {
    city,
    token,
  });
}

export function fetchOrder(city: string, token: string, orderId: string) {
  return request<Order>("GET", `/api/orders/${encodeURIComponent(orderId)}`, { city, token });
}

export function updateOrderStatus(city: string, token: string, orderId: string, status: OrderStatus | string, reason?: string) {
  return request<Order>("POST", `/api/orders/${encodeURIComponent(orderId)}/status`, {
    city,
    token,
    body: reason ? { status, reason } : { status },
  });
}

export function cancelOrder(city: string, token: string, orderId: string, reason?: string) {
  return request<Order>("POST", `/api/orders/${encodeURIComponent(orderId)}/cancel`, {
    city,
    token,
    body: reason ? { reason } : {},
  });
}

// ---------- Riders ----------

export function fetchOffers(city: string, token: string, riderId: string) {
  return request<{ offers: Offer[] }>("GET", `/api/riders/${encodeURIComponent(riderId)}/offers`, { city, token });
}

export function acceptOffer(city: string, token: string, riderId: string, offerId: string) {
  return request<{ ok: boolean; order: Order; offer_id: string }>(
    "POST",
    `/api/riders/${encodeURIComponent(riderId)}/offers/${encodeURIComponent(offerId)}/accept`,
    { city, token, body: {} },
  );
}

export function declineOffer(city: string, token: string, riderId: string, offerId: string) {
  return request<{ ok: boolean; declined: boolean; offer_id: string; order_id: string }>(
    "POST",
    `/api/riders/${encodeURIComponent(riderId)}/offers/${encodeURIComponent(offerId)}/decline`,
    { city, token, body: {} },
  );
}

export function acceptBatch(city: string, token: string, riderId: string, batchId: string) {
  return request<{ ok: boolean; batch_id: string; order_ids: string[]; orders: Order[] }>(
    "POST",
    `/api/riders/${encodeURIComponent(riderId)}/batches/${encodeURIComponent(batchId)}/accept`,
    { city, token, body: {} },
  );
}

export function fetchRider(city: string, token: string, riderId: string) {
  return request<RiderStatus>("GET", `/api/riders/${encodeURIComponent(riderId)}`, { city, token });
}

export function postLocation(city: string, token: string, riderId: string, lat: number, lng: number) {
  return request<{ ok: boolean; online: boolean; last_seen: string; eta_updates?: unknown[] }>(
    "POST",
    `/api/riders/${encodeURIComponent(riderId)}/location`,
    { city, token, body: { lat, lng } },
  );
}

// ---------- Ops / support ----------

export function fetchDelays(city: string, token: string, opts: { include_delivered?: boolean; limit?: number } = {}) {
  return request<DelaysResponse>(
    "GET",
    `/api/ops/delays${qs({ include_delivered: opts.include_delivered ? "1" : undefined, limit: opts.limit })}`,
    { city, token },
  );
}

export function fetchStats(city: string, token: string) {
  return request<DispatchStats>("GET", "/api/dispatch/stats", { city, token });
}

export function askSupport(city: string, token: string | null, question: string, orderId?: string) {
  const body: Record<string, unknown> = { question };
  if (orderId) body.order_id = orderId;
  return request<SupportAnswer>("POST", "/api/support/ask", { city, token, body });
}

// ---------- Demo payment webhook (signed client-side with the documented test secret) ----------

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface PaymentWebhookResult {
  received: boolean;
  duplicate?: boolean;
  event_id: string;
  order_id: string;
  payment_status: string;
  order?: Order;
}

export async function payOrderDemo(city: string, orderId: string, amount: number, eventId?: string): Promise<PaymentWebhookResult> {
  const raw = JSON.stringify({
    id: eventId ?? `evt_ui_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
    type: "payment.succeeded",
    data: { order_id: orderId, amount: Math.round(amount * 100) / 100 },
  });
  const t = Math.floor(Date.now() / 1000);
  const signature = await hmacHex(WEBHOOK_SECRET, `${t}.${raw}`);
  return request<PaymentWebhookResult>("POST", "/api/payments/webhook", {
    city,
    rawBody: raw,
    headers: { "X-Signature": `t=${t},v1=${signature}` },
  });
}

// ---------- Realtime order stream (SSE over fetch so the Authorization header works) ----------

export type StreamState = "connecting" | "live" | "reconnecting" | "closed";

export interface OrderStreamHandlers {
  onEvent(event: TrackingEvent): void;
  onState(state: StreamState, detail?: string): void;
}

export interface Cancelable {
  close(): void;
}

export function streamOrder(city: string, token: string, orderId: string, handlers: OrderStreamHandlers): Cancelable {
  let closed = false;
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const connect = async (): Promise<void> => {
    if (closed) return;
    handlers.onState(attempt === 0 ? "connecting" : "reconnecting");
    controller = new AbortController();
    try {
      const sentAt = Date.now();
      const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/track`, {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          Authorization: `Bearer ${token}`,
          "X-City-Id": city,
        },
        signal: controller.signal,
        cache: "no-store",
      });
      syncClockFromResponse(res, sentAt);
      if (!res.ok || !res.body) {
        let detail = `Stream failed (${res.status})`;
        try {
          const payload = (await res.json()) as { error?: { message?: string } };
          detail = payload?.error?.message || detail;
        } catch {
          /* keep default */
        }
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          closed = true;
          handlers.onState("closed", detail);
          return;
        }
        throw new Error(detail);
      }
      attempt = 0;
      handlers.onState("live");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf("\n\n");
        while (idx !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const rawLine of frame.split("\n")) {
            const line = rawLine.replace(/\r$/, "");
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload) continue;
            try {
              handlers.onEvent(JSON.parse(payload) as TrackingEvent);
            } catch {
              /* ignore malformed frames */
            }
          }
          idx = buffer.indexOf("\n\n");
        }
      }
      if (!closed) throw new Error("Stream ended");
    } catch (err) {
      if (closed) return;
      attempt += 1;
      handlers.onState("reconnecting", err instanceof Error ? err.message : "Connection lost");
    }
    if (closed) return;
    const delay = Math.min(8000, 500 * attempt + 250 + Math.random() * 300);
    timer = setTimeout(() => void connect(), delay);
  };

  void connect();
  return {
    close() {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      controller?.abort();
      handlers.onState("closed");
    },
  };
}
