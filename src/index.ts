import { TomatoCore } from "./core";
import { getConfig, type Env } from "./env";
import { errorBody } from "./lib/errors";
import { normalizeCityId } from "./lib/city";
import { docsHtml } from "./docs";
import { openapiDocument } from "./openapi";
import { APP_CSS, APP_JS } from "./generated/web-assets";

export { TomatoCore };

const APP_VERSION = "1.2.0";
const SPA_PATHS = new Set(["/", "/ops", "/track", "/rider", "/lab"]);

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

const JS_ETAG = `"js-${fnv1a(APP_JS)}"`;
const CSS_ETAG = `"css-${fnv1a(APP_CSS)}"`;

function assetResponse(request: Request, body: string, contentType: string, etag: string): Response {
  const headers = new Headers({
    "Content-Type": contentType,
    "Cache-Control": "public, max-age=600",
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
  });
  if (request.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: 200, headers });
}

const FAVICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="M16 30.5c6.7 0 11.6-4.4 11.6-10.7C27.6 13.3 22.8 9.4 16 9.4S4.4 13.3 4.4 19.8C4.4 26.1 9.3 30.5 16 30.5Z" fill="#E23A2E"/><path d="M16 10.4c-3.2-1.7-6.1-1.5-8.5.5 2.7 1.6 5.5 1.6 8.5-.5Zm0 0c3.2-1.7 6.1-1.5 8.5.5-2.7 1.6-5.5 1.6-8.5-.5Zm0 0c-1.2-2.3-1.1-4.4.2-6.4 1.2 2 1.2 4.1-.2 6.4Z" fill="#1F7A4C"/></svg>`,
  );

function appHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Tomato Live — Dispatch & live order tracking</title>
<meta name="description" content="Tomato Live: a production-style order dispatch and live tracking console — live city map, surge pricing, rider app, customer tracking and grounded AI support.">
<meta name="theme-color" content="#F3EFE7">
<link rel="icon" href="${FAVICON}">
<style>html,body{background:#f3efe7;margin:0}.boot{min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f3efe7;color:#1c1713;font-family:system-ui,-apple-system,'Segoe UI',sans-serif}.boot-inner{display:flex;flex-direction:column;align-items:center;gap:14px}.boot strong{font-size:20px;letter-spacing:-.04em}.boot span{font-size:12.5px;color:#786f65}.boot i{width:28px;height:28px;border-radius:50%;border:2.5px solid #e8e1d5;border-top-color:#e23a2e;animation:bootspin .8s linear infinite}@keyframes bootspin{to{transform:rotate(360deg)}}</style>
<link rel="stylesheet" href="/assets/app.css?v=${APP_VERSION}">
</head>
<body>
<div id="app"><div class="boot"><div class="boot-inner"><i></i><strong>tomato<span style="color:#e23a2e">live</span></strong><span>Warming up the dispatch console…</span></div></div></div>
<noscript><div style="padding:24px;font-family:system-ui,sans-serif;text-align:center">Tomato Live's console, customer tracking and rider app need JavaScript. The API is still available — see <a href="/docs">/docs</a> for the OpenAPI reference.</div></noscript>
<script src="/assets/app.js?v=${APP_VERSION}" defer></script>
</body>
</html>`;
}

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
      // Frontend assets (Preact app + bundled CSS/fonts, embedded at build time).
      if (method === "GET" && url.pathname === "/assets/app.js") {
        return assetResponse(request, APP_JS, "text/javascript; charset=utf-8", JS_ETAG);
      }
      if (method === "GET" && url.pathname === "/assets/app.css") {
        return assetResponse(request, APP_CSS, "text/css; charset=utf-8", CSS_ETAG);
      }
      if (method === "GET" && url.pathname === "/favicon.ico") {
        return new Response(null, { status: 204, headers: { "Cache-Control": "public, max-age=86400" } });
      }
      const normalizedPath = url.pathname.replace(/\/+$/, "") || "/";
      if (method === "GET" && SPA_PATHS.has(normalizedPath)) return html(appHtml());
      if (url.pathname === "/api-info" && method === "GET") return html(LANDING_HTML);
      if (url.pathname === "/docs" || url.pathname === "/docs/") return html(docsHtml());
      if (url.pathname === "/openapi.json" && method === "GET") return json(openapiDocument(env, url));
      if ((url.pathname === "/health" || url.pathname === "/api/health") && method === "GET") {
        return json({ status: "ok", service: "tomato-live", time: new Date().toISOString(), version: APP_VERSION });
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
