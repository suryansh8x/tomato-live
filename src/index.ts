import { TomatoCore } from "./core";
import { getConfig, type Env } from "./env";
import { errorBody } from "./lib/errors";
import { normalizeCityId } from "./lib/city";
import { docsHtml } from "./docs";
import { openapiDocument } from "./openapi";

export { TomatoCore };

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Idempotency-Key, X-Signature, X-City-Id, Upgrade, Last-Event-ID",
  "Access-Control-Expose-Headers": "Idempotent-Replayed, Content-Type, X-City-Id, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-RateLimit-Bucket, Retry-After",
  "Access-Control-Max-Age": "86400",
};

function withCors(response: Response, extraHeaders: Record<string, string> = {}): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function json(body: unknown, status = 200): Response {
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8" });
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  return new Response(JSON.stringify(body), { status, headers });
}

function html(body: string, status = 200): Response {
  const headers = new Headers({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  return new Response(body, { status, headers });
}

const LANDING_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tomato Live — Dispatch & Tracking API</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:760px;margin:48px auto;padding:0 20px;color:#1c1917;line-height:1.55}code{background:#f5f5f4;padding:2px 6px;border-radius:5px}h1{font-size:2rem;margin-bottom:.2rem}.tomato{color:#dc2626}a{color:#b91c1c}</style></head>
<body><h1><span class="tomato">Tomato</span> Live</h1>
<p>Multi-city order dispatch and live tracking backend: idempotent orders, payment-gated state machine, geo-indexed rider locations, queue-driven nearest-rider dispatch with 30s offers, surge-aware priority, route batching, SSE/WebSocket tracking with live ETA, signed payment webhooks, rate limiting, and grounded AI support.</p>
<ul><li><a href="/docs">API documentation (Swagger UI)</a></li><li><a href="/openapi.json">OpenAPI 3 specification</a></li><li><a href="/health">Health check</a></li><li><a href="/api/dispatch/stats">Dispatch stats (admin token)</a></li></ul>
<p>Read the <code>README.md</code> in the repository for architecture, test hooks, simulator and concurrency walkthrough.</p></body></html>`;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    try {
      if (url.pathname === "/" && method === "GET") return html(LANDING_HTML);
      if (url.pathname === "/docs" || url.pathname === "/docs/") return html(docsHtml());
      if (url.pathname === "/openapi.json" && method === "GET") return json(openapiDocument(env, url));
      if ((url.pathname === "/health" || url.pathname === "/api/health") && method === "GET") {
        return json({ status: "ok", service: "tomato-live", time: new Date().toISOString(), version: "1.1.0" });
      }

      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        const cfg = getConfig(env);
        let city: string | null = null;
        let internalPath = url.pathname;
        // /api/cities/:city/summary routes directly to that city's shard.
        const summaryMatch = /^\/api\/cities\/([^/]+)\/summary\/?$/.exec(url.pathname);
        if (summaryMatch) {
          let rawCity = summaryMatch[1];
          try {
            rawCity = decodeURIComponent(rawCity);
          } catch {
            /* keep raw segment */
          }
          city = normalizeCityId(rawCity);
          if (!city) {
            return json(errorBody("INVALID_CITY_ID", "City must be 1-32 chars of a-z, 0-9, '_' or '-'"), 400);
          }
          internalPath = "/api/city/summary";
        } else {
          const rawCity = request.headers.get("x-city-id") ?? url.searchParams.get("city");
          if (rawCity !== null) {
            city = normalizeCityId(rawCity);
            if (!city) {
              return json(errorBody("INVALID_CITY_ID", "City must be 1-32 chars of a-z, 0-9, '_' or '-'"), 400);
            }
          } else {
            city = normalizeCityId(cfg.cityId) ?? "default";
          }
        }

        // One Durable Object per city: distinct cities never share orders, riders, queues or sockets.
        const stub = env.CORE.get(env.CORE.idFromName(city));
        const internalUrl = new URL(request.url);
        internalUrl.protocol = "https:";
        internalUrl.host = "core.internal";
        internalUrl.port = "";
        internalUrl.pathname = internalPath;
        const headers = new Headers(request.headers);
        // Forward the original client URL and resolved city without losing upgrade/SSE semantics.
        headers.set("x-tomato-public-url", request.url);
        headers.set("x-tomato-city", city);
        const init: RequestInit = {
          method,
          headers,
          body: method === "GET" || method === "HEAD" ? undefined : request.body,
          redirect: "manual",
        };
        const forwarded = new Request(internalUrl.toString(), init);
        const response = await stub.fetch(forwarded);
        const isUpgrade = (request.headers.get("upgrade") || "").toLowerCase() === "websocket" || response.status === 101;
        if (isUpgrade) return response; // 101 responses carry webSocket and must not be wrapped
        return withCors(response, { "X-City-Id": city });
      }

      const body = errorBody("NOT_FOUND", `No route matches ${method} ${url.pathname}`);
      return json(body, 404);
    } catch (err) {
      console.error("Worker error", err);
      return json(errorBody("INTERNAL_ERROR", "An unexpected error occurred"), 500);
    }
  },
} satisfies ExportedHandler<Env>;
