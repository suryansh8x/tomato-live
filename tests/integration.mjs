#!/usr/bin/env node
/**
 * End-to-end integration tests.
 *
 * By default this starts a local `wrangler dev` with short test clocks
 * (offer timeout 2s, rider offline 6s) and a fresh persist directory.
 * Set BASE_URL to run against an existing deployment instead (uses its
 * configured clocks; the reset hook is skipped in that mode).
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXTERNAL = Boolean(process.env.BASE_URL);
const ALLOW_RESET = !EXTERNAL || process.env.ALLOW_RESET === "1";
const LOCAL_SHORT_CLOCKS = !EXTERNAL;
const PORT = Number(process.env.PORT || 8799);
const BASE = (process.env.BASE_URL || `http://127.0.0.1:${PORT}`).replace(/\/$/, "");
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || "whsec_aiopen_r2_test";
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || "admin@tomato.local";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "tomato-admin-demo";
const NEAR = { lat: 12.9716, lng: 77.5946 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let child = null;
let persistDir = null;
let serverLog = "";
let passed = 0;

async function waitForHealth(timeoutMs = 45000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return;
    } catch {
      /* server still starting */
    }
    await sleep(250);
  }
  throw new Error(`Local server did not become healthy.\n${serverLog.slice(-3000)}`);
}

async function startServer() {
  if (EXTERNAL) return;
  persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "tomato-live-it-"));
  const wrangler = path.join(ROOT, "node_modules", ".bin", "wrangler");
  const args = [
    "dev",
    "--port", String(PORT),
    "--ip", "127.0.0.1",
    "--local",
    "--persist-to", persistDir,
    "--var", "OFFER_TIMEOUT_SECONDS:2",
    "--var", "RIDER_OFFLINE_SECONDS:6",
    "--var", "MAX_DISPATCH_RETRIES:3",
    "--var", "DISPATCH_GRACE_SECONDS:2",
  ];
  child = spawn(wrangler, args, { cwd: ROOT, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (d) => (serverLog += d.toString()));
  child.stderr.on("data", (d) => (serverLog += d.toString()));
  await waitForHealth();
}

async function stopServer() {
  if (child) {
    child.kill("SIGTERM");
    await Promise.race([new Promise((r) => child.once("exit", r)), sleep(3000)]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  if (persistDir) {
    try {
      fs.rmSync(persistDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

async function api(pathname, { method = "GET", token, body, rawBody, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) payload = rawBody;
  else if (body !== undefined) {
    payload = JSON.stringify(body);
    h["Content-Type"] = h["Content-Type"] || "application/json";
  }
  const res = await fetch(`${BASE}${pathname}`, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON (e.g. HTML/SSE) */
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function poll(fn, predicate, { timeout = 9000, interval = 150, label = "condition" } = {}) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    last = await fn();
    if (predicate(last)) return last;
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)?.slice(0, 800)}`);
}

let eventCounter = 0;
function nextEventId() {
  return `evt_it_${Date.now()}_${++eventCounter}`;
}

function signWebhook(event, { secret = SECRET, timestamp = Math.floor(Date.now() / 1000), raw } = {}) {
  const rawBody = raw ?? JSON.stringify(event);
  const sig = crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return { rawBody, header: `t=${timestamp},v1=${sig}`, timestamp };
}

async function resetAndActors(spec) {
  if (ALLOW_RESET) {
    const reset = await api("/api/eval/reset", { method: "POST" });
    assert.equal(reset.status, 200);
  }
  const res = await api("/api/eval/actors", { method: "POST", body: { near: NEAR, rider_capacity: 2, ...spec } });
  assert.equal(res.status, 200, res.text);
  return res.json;
}

async function createOrder(customerToken, restaurantId, overrides = {}, key = `idem_${Date.now()}_${Math.random()}`) {
  const body = {
    restaurant_id: restaurantId,
    total: 20,
    items: [{ name: "Margherita", qty: 1, price: 20 }],
    ...overrides,
  };
  return api("/api/orders", { method: "POST", token: customerToken, headers: { "Idempotency-Key": key }, body });
}

async function payOrder(orderId, amount, opts = {}) {
  const event = opts.event ?? { id: nextEventId(), type: "payment.succeeded", data: { order_id: orderId, amount } };
  const signed = signWebhook(event, opts.sign);
  const res = await api("/api/payments/webhook", {
    method: "POST",
    headers: { "X-Signature": opts.signatureHeader ?? signed.header, "Content-Type": "application/json" },
    rawBody: opts.rawBody ?? signed.rawBody,
  });
  return { res, event, signed };
}

async function readyOrder({ customer, restaurant, total = 20, body = {} }) {
  const created = await createOrder(customer.token, restaurant.id, { total, ...body });
  assert.equal(created.status, 201, created.text);
  const id = created.json.id;
  const paid = await payOrder(id, total);
  assert.equal(paid.res.status, 200, paid.res.text);
  const accepted = await api(`/api/orders/${id}/status`, { method: "POST", token: restaurant.token, body: { status: "ACCEPTED" } });
  assert.equal(accepted.status, 200, accepted.text);
  const ready = await api(`/api/orders/${id}/status`, { method: "POST", token: restaurant.token, body: { status: "READY" } });
  assert.equal(ready.status, 200, ready.text);
  return { id, created: created.json, ready: ready.json };
}

async function riderOffers(rider) {
  const res = await api(`/api/riders/${rider.id}/offers`, { token: rider.token });
  assert.equal(res.status, 200, res.text);
  return res.json.offers;
}

async function ping(rider, lat, lng) {
  return api(`/api/riders/${rider.id}/location`, { method: "POST", token: rider.token, body: { lat, lng } });
}

async function openSse(orderId, token, { queryToken = false } = {}) {
  const ac = new AbortController();
  const url = queryToken ? `${BASE}/api/orders/${orderId}/track?token=${encodeURIComponent(token)}` : `${BASE}/api/orders/${orderId}/track`;
  const res = await fetch(url, { headers: queryToken ? {} : { Authorization: `Bearer ${token}` }, signal: ac.signal });
  assert.equal(res.status, 200, `SSE connect failed: ${res.status}`);
  assert.match(res.headers.get("content-type") || "", /text\/event-stream/);
  const events = [];
  let buffer = "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pumpDone = false;
  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data) continue;
            try {
              events.push(JSON.parse(data));
            } catch {
              /* ignore non-JSON keepalive data */
            }
          }
        }
      }
    } catch {
      /* aborted */
    } finally {
      pumpDone = true;
    }
  })();

  async function waitFor(predicate, { after = 0, timeout = 6000, label = "SSE event" } = {}) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      for (let i = after; i < events.length; i++) {
        if (predicate(events[i])) return events[i];
      }
      if (pumpDone) break;
      await sleep(30);
    }
    throw new Error(`Timed out waiting for ${label}; events=${JSON.stringify(events.map((e) => ({ type: e.type, status: e.status, eta: e.eta_seconds })))}`);
  }

  async function close() {
    ac.abort();
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
    await pump;
  }

  return { res, events, waitFor, close, mark: () => events.length };
}

const tests = [];
const raceDelivered = new Set();
function test(name, fn) {
  tests.push({ name, fn });
}

// ---------------------------------------------------------------------------

test("docs, health, error format and eval validation", async () => {
  const health = await api("/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.status, "ok");

  const docs = await api("/docs");
  assert.equal(docs.status, 200);
  assert.match(docs.headers.get("content-type") || "", /text\/html/);
  assert.match(docs.text, /openapi\.json|SwaggerUIBundle/);
  assert.match(docs.text, /SwaggerUIBundle|fallback/);

  const spec = await api("/openapi.json");
  assert.equal(spec.status, 200);
  for (const p of [
    "/api/orders",
    "/api/orders/{id}",
    "/api/orders/{id}/status",
    "/api/orders/{id}/track",
    "/api/riders/{id}/location",
    "/api/riders/{id}/offers",
    "/api/riders/{id}/offers/{offerId}/accept",
    "/api/payments/webhook",
    "/api/eval/actors",
    "/api/support/ask",
    "/api/surge",
    "/api/cities/{city}/summary",
  ]) {
    assert.ok(spec.json.paths[p], `OpenAPI missing ${p}`);
  }

  const unauth = await api("/api/orders");
  assert.equal(unauth.status, 401);
  assert.equal(unauth.json.code, "UNAUTHORIZED");
  assert.equal(unauth.json.error.code, "UNAUTHORIZED");
  assert.equal(unauth.json.error.message, unauth.json.message);
  assert.equal(unauth.headers.get("access-control-allow-origin"), "*");

  const badCount = await api("/api/eval/actors", { method: "POST", body: { riders: -1 } });
  assert.equal(badCount.status, 400);
  assert.equal(badCount.json.code, "VALIDATION_ERROR");
  const badNear = await api("/api/eval/actors", { method: "POST", body: { riders: 1, near: { lat: 100, lng: 0 } } });
  assert.equal(badNear.status, 400);
  const badToken = await api("/api/orders", { token: "not.a.jwt" });
  assert.equal(badToken.status, 401);

  const wrongLogin = await api("/api/auth/login", { method: "POST", body: { email: ADMIN_EMAIL, password: "wrong" } });
  assert.equal(wrongLogin.status, 401);
  const login = await api("/api/auth/login", { method: "POST", body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  assert.equal(login.status, 200);
  assert.equal(login.json.role, "admin");
  const stats = await api("/api/dispatch/stats", { token: login.json.token });
  assert.equal(stats.status, 200);
});

test("order creation is validated, idempotent and protected", async () => {
  const actors = await resetAndActors({ riders: 2, restaurants: 1, customers: 2, rider_capacity: 2 });
  const [customer, otherCustomer] = actors.customers;
  const restaurant = actors.restaurants[0];

  const noKey = await api("/api/orders", { method: "POST", token: customer.token, body: { restaurant_id: restaurant.id, total: 10 } });
  assert.equal(noKey.status, 400);
  assert.equal(noKey.json.code, "IDEMPOTENCY_KEY_REQUIRED");

  const wrongRole = await api("/api/orders", {
    method: "POST",
    token: actors.riders[0].token,
    headers: { "Idempotency-Key": "rider-key" },
    body: { restaurant_id: restaurant.id, total: 10 },
  });
  assert.equal(wrongRole.status, 403);

  const badBody = await createOrder(customer.token, restaurant.id, { total: "lots" }, "bad-body-key");
  assert.equal(badBody.status, 400);
  assert.equal(badBody.json.code, "VALIDATION_ERROR");
  const badJson = await api("/api/orders", { method: "POST", token: customer.token, headers: { "Idempotency-Key": "bad-json" }, rawBody: "{oops" });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.code, "INVALID_JSON");
  const badLat = await createOrder(customer.token, restaurant.id, { delivery: { lat: 91, lng: 0 } }, "bad-lat");
  assert.equal(badLat.status, 400);

  const key = "idem-order-1";
  const first = await createOrder(customer.token, restaurant.id, { total: 24.5, items: [{ name: "Pizza", qty: 1, price: 24.5 }] }, key);
  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.status, "PLACED");
  assert.equal(first.json.total, 24.5);
  assert.equal(first.json.payment_status, "PENDING");
  assert.equal(first.json.paid, false);
  assert.match(first.json.id, /^ord_/);
  assert.ok(first.json.eta_seconds > 0);
  assert.equal(first.headers.get("idempotent-replayed"), "false");

  const replay = await createOrder(customer.token, restaurant.id, { total: 24.5, items: [{ name: "Pizza", qty: 1, price: 24.5 }] }, key);
  assert.equal(replay.status, 201);
  assert.equal(replay.json.id, first.json.id);
  assert.equal(replay.headers.get("idempotent-replayed"), "true");

  const conflict = await createOrder(customer.token, restaurant.id, { total: 99, items: [{ name: "Pizza", qty: 1, price: 99 }] }, key);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.code, "IDEMPOTENCY_KEY_REUSED");

  const sameKeyOtherCustomer = await createOrder(otherCustomer.token, restaurant.id, { total: 12 }, key);
  assert.equal(sameKeyOtherCustomer.status, 201);
  assert.notEqual(sameKeyOtherCustomer.json.id, first.json.id);

  const autoTotal = await createOrder(customer.token, restaurant.id, { total: undefined, items: [{ name: "A", qty: 2, price: 9.5 }, { name: "B", qty: 1, price: 5 }] }, "auto-total");
  assert.equal(autoTotal.status, 201);
  assert.equal(autoTotal.json.total, 24);

  const get = await api(`/api/orders/${first.json.id}`, { token: customer.token });
  assert.equal(get.status, 200);
  assert.equal(get.json.id, first.json.id);
  assert.equal(get.json.status, "PLACED");
  assert.equal(get.json.total, 24.5);
  const otherGet = await api(`/api/orders/${first.json.id}`, { token: otherCustomer.token });
  assert.equal(otherGet.status, 403);
  const noAuthGet = await api(`/api/orders/${first.json.id}`);
  assert.equal(noAuthGet.status, 401);
  const missingGet = await api("/api/orders/ord_missing", { token: customer.token });
  assert.equal(missingGet.status, 404);
  const listed = await api("/api/orders?limit=10", { token: customer.token });
  assert.equal(listed.status, 200);
  assert.ok(listed.json.orders.every((o) => o.customer_id === customer.id));
});

test("payment webhook: forged/stale/replayed events are rejected or idempotent; acceptance requires payment", async () => {
  const actors = await resetAndActors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 1 });
  const customer = actors.customers[0];
  const restaurant = actors.restaurants[0];
  const created = await createOrder(customer.token, restaurant.id, { total: 25.5 }, "pay-order");
  assert.equal(created.status, 201);
  const orderId = created.json.id;

  const unpaidAccept = await api(`/api/orders/${orderId}/status`, { method: "POST", token: restaurant.token, body: { status: "ACCEPTED" } });
  assert.equal(unpaidAccept.status, 409);
  assert.equal(unpaidAccept.json.code, "PAYMENT_REQUIRED");

  const goodEvent = { id: "evt_payment_1", type: "payment.succeeded", data: { order_id: orderId, amount: 25.5 } };
  const forged = await payOrder(orderId, 25.5, { event: goodEvent, sign: { secret: "wrong_secret" } });
  assert.equal(forged.res.status, 401);
  assert.equal(forged.res.json.code, "INVALID_SIGNATURE");

  const goodSigned = signWebhook(goodEvent);
  const tampered = await api("/api/payments/webhook", {
    method: "POST",
    headers: { "X-Signature": goodSigned.header, "Content-Type": "application/json" },
    rawBody: goodSigned.rawBody.replace("25.5", "1.5"),
  });
  assert.equal(tampered.status, 401);

  const noSig = await api("/api/payments/webhook", { method: "POST", body: goodEvent, headers: { "Content-Type": "application/json" } });
  assert.equal(noSig.status, 401);

  const staleSigned = signWebhook(goodEvent, { timestamp: Math.floor(Date.now() / 1000) - 3600 });
  const stale = await api("/api/payments/webhook", {
    method: "POST",
    headers: { "X-Signature": staleSigned.header, "Content-Type": "application/json" },
    rawBody: staleSigned.rawBody,
  });
  assert.equal(stale.status, 401);

  const malformedSigned = signWebhook({}, { raw: "{not json" });
  const malformed = await api("/api/payments/webhook", {
    method: "POST",
    headers: { "X-Signature": malformedSigned.header, "Content-Type": "application/json" },
    rawBody: malformedSigned.rawBody,
  });
  assert.equal(malformed.status, 400);

  const mismatchOrder = (await createOrder(customer.token, restaurant.id, { total: 12 }, "pay-alt-amount")).json;
  const altEvent = signWebhook({ id: "evt_payment_alt_amount", type: "payment.succeeded", data: { order_id: mismatchOrder.id, amount: 10 } });
  const alt = await api("/api/payments/webhook", {
    method: "POST",
    headers: { "X-Signature": altEvent.header, "Content-Type": "application/json" },
    rawBody: altEvent.rawBody,
  });
  assert.equal(alt.status, 200, alt.text);
  assert.equal((await api(`/api/orders/${mismatchOrder.id}`, { token: customer.token })).json.paid_amount, 10);

  const unsupportedEvent = { id: "evt_other", type: "payment.failed", data: { order_id: orderId, amount: 25.5 } };
  const unsupported = await payOrder(orderId, 25.5, { event: unsupportedEvent });
  assert.equal(unsupported.res.status, 400);
  assert.equal(unsupported.res.json.code, "UNSUPPORTED_EVENT");

  const missingOrderEvent = { id: "evt_missing_order", type: "payment.succeeded", data: { order_id: "ord_does_not_exist", amount: 25.5 } };
  const missingOrder = await payOrder("ord_does_not_exist", 25.5, { event: missingOrderEvent });
  assert.equal(missingOrder.res.status, 404);

  const stillUnpaid = await api(`/api/orders/${orderId}`, { token: customer.token });
  assert.equal(stillUnpaid.json.payment_status, "PENDING");
  assert.equal(stillUnpaid.json.status, "PLACED");

  // Valid, correctly signed payment.
  const valid = await api("/api/payments/webhook", {
    method: "POST",
    headers: { "X-Signature": goodSigned.header, "Content-Type": "application/json" },
    rawBody: goodSigned.rawBody,
  });
  assert.equal(valid.status, 200, valid.text);
  assert.equal(valid.json.received, true);
  assert.equal(valid.json.duplicate, false);
  assert.equal(valid.json.payment_status, "SUCCEEDED");

  // Exact replay: idempotent 200, no double effect.
  const replay = await api("/api/payments/webhook", {
    method: "POST",
    headers: { "X-Signature": goodSigned.header, "Content-Type": "application/json" },
    rawBody: goodSigned.rawBody,
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.duplicate, true);

  // Same event id with a different raw payload (even if validly signed) is rejected.
  const reusedEvent = { id: "evt_payment_1", type: "payment.succeeded", data: { order_id: orderId, amount: 25.5, extra: true } };
  const reused = await payOrder(orderId, 25.5, { event: reusedEvent });
  assert.equal(reused.res.status, 409);
  assert.equal(reused.res.json.code, "PAYMENT_EVENT_REUSED");

  // A distinct event for an already-paid order is a duplicate, not a second payment.
  const secondEvent = { id: "evt_payment_2", type: "payment.succeeded", data: { order_id: orderId, amount: 25.5 } };
  const second = await payOrder(orderId, 25.5, { event: secondEvent });
  assert.equal(second.res.status, 200);
  assert.equal(second.res.json.duplicate, true);
  assert.equal(second.res.json.already_paid, true);

  const paid = await api(`/api/orders/${orderId}`, { token: customer.token });
  assert.equal(paid.json.payment_status, "SUCCEEDED");
  assert.equal(paid.json.paid, true);
  assert.equal(paid.json.paid_amount, 25.5);
  assert.equal(paid.json.status, "PLACED");

  const accepted = await api(`/api/orders/${orderId}/status`, { method: "POST", token: restaurant.token, body: { status: "ACCEPTED" } });
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.json.status, "ACCEPTED");
});

test("state machine, roles and cancellation rules", async () => {
  const actors = await resetAndActors({ riders: 1, restaurants: 2, customers: 1, rider_capacity: 1 });
  const customer = actors.customers[0];
  const [restaurant, otherRestaurant] = actors.restaurants;
  const rider = actors.riders[0];

  // Illegal jumps and role violations on an unpaid/paid order.
  const placed = await createOrder(customer.token, restaurant.id, { total: 15 }, "sm-1");
  const id = placed.json.id;
  const illegalReady = await api(`/api/orders/${id}/status`, { method: "POST", token: restaurant.token, body: { status: "READY" } });
  assert.equal(illegalReady.status, 409);
  assert.equal(illegalReady.json.code, "ILLEGAL_TRANSITION");
  const customerAccept = await api(`/api/orders/${id}/status`, { method: "POST", token: customer.token, body: { status: "ACCEPTED" } });
  assert.equal(customerAccept.status, 403);
  const riderAccept = await api(`/api/orders/${id}/status`, { method: "POST", token: rider.token, body: { status: "ACCEPTED" } });
  assert.equal(riderAccept.status, 403);
  const otherRestAccept = await api(`/api/orders/${id}/status`, { method: "POST", token: otherRestaurant.token, body: { status: "ACCEPTED" } });
  assert.equal(otherRestAccept.status, 403);

  const paid = await payOrder(id, 15);
  assert.equal(paid.res.status, 200);
  const accepted = await api(`/api/orders/${id}/status`, { method: "POST", token: restaurant.token, body: { status: "ACCEPTED" } });
  assert.equal(accepted.status, 200);
  const repeatAccept = await api(`/api/orders/${id}/status`, { method: "POST", token: restaurant.token, body: { status: "ACCEPTED" } });
  assert.equal(repeatAccept.status, 409);
  assert.equal(repeatAccept.json.code, "ILLEGAL_TRANSITION");
  const skipToPickup = await api(`/api/orders/${id}/status`, { method: "POST", token: restaurant.token, body: { status: "PICKED_UP" } });
  assert.equal(skipToPickup.status, 403);
  const restaurantPickup = await api(`/api/orders/${id}/status`, { method: "POST", token: restaurant.token, body: { status: "PICKED_UP" } });
  assert.equal(restaurantPickup.status, 403);
  const customerReady = await api(`/api/orders/${id}/status`, { method: "POST", token: customer.token, body: { status: "READY" } });
  assert.equal(customerReady.status, 403);
  const unknownStatus = await api(`/api/orders/${id}/status`, { method: "POST", token: restaurant.token, body: { status: "FLYING" } });
  assert.equal(unknownStatus.status, 400);
  const ready = await api(`/api/orders/${id}/status`, { method: "POST", token: restaurant.token, body: { status: "READY" } });
  assert.equal(ready.status, 200);
  assert.equal(ready.json.status, "READY");
  // Admin cannot skip PICKED_UP -> DELIVERED or deliver without pickup.
  const adminLogin = await api("/api/auth/login", { method: "POST", body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  const adminToken = adminLogin.json.token;
  const skipDeliver = await api(`/api/orders/${id}/status`, { method: "POST", token: adminToken, body: { status: "DELIVERED" } });
  assert.equal(skipDeliver.status, 409);
  assert.equal(skipDeliver.json.code, "ILLEGAL_TRANSITION");

  // Customer can cancel PLACED only.
  const cancelPlaced = await createOrder(customer.token, restaurant.id, { total: 5 }, "sm-cancel-placed");
  const c1 = await api(`/api/orders/${cancelPlaced.json.id}/status`, { method: "POST", token: customer.token, body: { status: "CANCELLED", reason: "changed mind" } });
  assert.equal(c1.status, 200);
  assert.equal(c1.json.status, "CANCELLED");
  assert.equal(c1.json.cancel_reason, "changed mind");
  const c1Again = await api(`/api/orders/${cancelPlaced.json.id}/status`, { method: "POST", token: customer.token, body: { status: "CANCELLED" } });
  assert.equal(c1Again.status, 409);
  const revive = await api(`/api/orders/${cancelPlaced.json.id}/status`, { method: "POST", token: restaurant.token, body: { status: "ACCEPTED" } });
  assert.equal(revive.status, 409);

  // Customer cannot cancel after ACCEPTED; restaurant can cancel ACCEPTED.
  const accOrder = await createOrder(customer.token, restaurant.id, { total: 6 }, "sm-cancel-acc");
  await payOrder(accOrder.json.id, 6);
  await api(`/api/orders/${accOrder.json.id}/status`, { method: "POST", token: restaurant.token, body: { status: "ACCEPTED" } });
  const custCancelAcc = await api(`/api/orders/${accOrder.json.id}/status`, { method: "POST", token: customer.token, body: { status: "CANCELLED" } });
  assert.equal(custCancelAcc.status, 409);
  assert.equal(custCancelAcc.json.code, "CANCELLATION_NOT_ALLOWED");
  const restCancelAcc = await api(`/api/orders/${accOrder.json.id}/cancel`, { method: "POST", token: restaurant.token, body: { reason: "out of stock" } });
  assert.equal(restCancelAcc.status, 200);
  assert.equal(restCancelAcc.json.status, "CANCELLED");

  // Restaurant cannot cancel READY; admin can (before pickup).
  const ready2 = await readyOrder({ customer, restaurant, total: 7 });
  const restCancelReady = await api(`/api/orders/${ready2.id}/status`, { method: "POST", token: restaurant.token, body: { status: "CANCELLED" } });
  assert.equal(restCancelReady.status, 409);
  assert.equal(restCancelReady.json.code, "CANCELLATION_NOT_ALLOWED");
  const adminCancel = await api(`/api/orders/${ready2.id}/status`, { method: "POST", token: adminToken, body: { status: "CANCELLED", reason: "ops" } });
  assert.equal(adminCancel.status, 200);
  assert.equal(adminCancel.json.status, "CANCELLED");
});

test("dispatch picks the nearest rider, accepts atomically, streams SSE/WebSocket with live ETA", async () => {
  const actors = await resetAndActors({ riders: 3, restaurants: 1, customers: 2, rider_capacity: 1 });
  const customer = actors.customers[0];
  const otherCustomer = actors.customers[1];
  const restaurant = actors.restaurants[0];
  const [farRider, nearestRider, midRider] = actors.riders;

  // Put riders at controlled distances from the restaurant (seeded at NEAR).
  assert.equal((await ping(farRider, NEAR.lat + 0.02, NEAR.lng)).status, 200);
  assert.equal((await ping(nearestRider, NEAR.lat + 0.001, NEAR.lng)).status, 200);
  assert.equal((await ping(midRider, NEAR.lat + 0.01, NEAR.lng)).status, 200);
  // Validation and authorization on the location endpoint.
  const badPing = await api(`/api/riders/${nearestRider.id}/location`, { method: "POST", token: nearestRider.token, body: { lat: 91, lng: 0 } });
  assert.equal(badPing.status, 400);
  const foreignPing = await api(`/api/riders/${nearestRider.id}/location`, { method: "POST", token: midRider.token, body: { lat: NEAR.lat, lng: NEAR.lng } });
  assert.equal(foreignPing.status, 403);
  const anonPing = await api(`/api/riders/${nearestRider.id}/location`, { method: "POST", body: { lat: NEAR.lat, lng: NEAR.lng } });
  assert.equal(anonPing.status, 401);

  const order = await readyOrder({ customer, restaurant, total: 30 });
  const orderId = order.id;

  // SSE auth: no token and wrong customer are rejected; query token works for EventSource.
  assert.equal((await api(`/api/orders/${orderId}/track`)).status, 401);
  assert.equal((await api(`/api/orders/${orderId}/track`, { token: otherCustomer.token })).status, 403);
  // EventSource-style auth via ?token works and receives the snapshot.
  const sseQuery = await openSse(orderId, customer.token, { queryToken: true });
  const querySnapshot = await sseQuery.waitFor((e) => e.type === "snapshot");
  assert.equal(querySnapshot.order_id, orderId);
  assert.equal(querySnapshot.status, "READY");

  // Nearest rider gets the only offer.
  const nearestOffer = await poll(() => riderOffers(nearestRider), (offers) => offers.some((o) => o.order_id === orderId), { label: "nearest rider offer" });
  const offer = nearestOffer.find((o) => o.order_id === orderId);
  assert.ok(offer.offer_id.startsWith("off_"));
  assert.equal(offer.order_id, orderId);
  assert.ok(offer.expires_in_seconds > 0 && offer.expires_in_seconds <= 30);
  assert.deepEqual(await riderOffers(farRider), []);
  assert.deepEqual(await riderOffers(midRider), []);

  // Concurrent duplicate accept: exactly one success, one conflict.
  const acceptRace = await Promise.all([
    api(`/api/riders/${nearestRider.id}/offers/${offer.offer_id}/accept`, { method: "POST", token: nearestRider.token }),
    api(`/api/riders/${nearestRider.id}/offers/${offer.offer_id}/accept`, { method: "POST", token: nearestRider.token }),
  ]);
  assert.deepEqual(acceptRace.map((r) => r.status).sort(), [200, 409]);
  const accepted = acceptRace.find((r) => r.status === 200);
  assert.equal(accepted.json.order.rider_id, nearestRider.id);
  assert.equal(accepted.json.order.status, "READY");
  assert.ok(accepted.json.order.eta_seconds > 0);
  const rejected = acceptRace.find((r) => r.status === 409);
  assert.equal(rejected.json.code, "OFFER_ALREADY_ACCEPTED");

  // The already-open query-token SSE stream receives the assignment event.
  const assignedEvent = await sseQuery.waitFor((e) => e.type === "rider_assigned", { label: "assignment on query-token SSE" });
  assert.equal(assignedEvent.rider_id, nearestRider.id);
  assert.ok(assignedEvent.eta_seconds > 0);
  await sseQuery.close();
  assert.deepEqual(await riderOffers(nearestRider), []);

  const foreignAccept = await api(`/api/riders/${farRider.id}/offers/${offer.offer_id}/accept`, { method: "POST", token: farRider.token });
  assert.equal(foreignAccept.status, 404);

  const orderAfterAccept = (await api(`/api/orders/${orderId}`, { token: customer.token })).json;
  assert.equal(orderAfterAccept.rider_id, nearestRider.id);
  assert.ok(orderAfterAccept.eta_seconds > 0);

  // Fresh SSE connection starts with a snapshot of the assigned READY order.
  const sse = await openSse(orderId, customer.token);
  const snapshot = await sse.waitFor((e) => e.type === "snapshot");
  assert.equal(snapshot.order.id, orderId);
  assert.equal(snapshot.status, "READY");
  assert.equal(snapshot.rider_id, nearestRider.id);
  assert.ok(snapshot.eta_seconds > 0);
  assert.ok(snapshot.rider_location.lat >= NEAR.lat);

  // SSE event flow: pickup -> location updates with decreasing ETA -> delivery.
  const markPickup = sse.mark();
  const pickup = await api(`/api/orders/${orderId}/status`, { method: "POST", token: nearestRider.token, body: { status: "PICKED_UP" } });
  assert.equal(pickup.status, 200, pickup.text);
  assert.equal(pickup.json.status, "PICKED_UP");
  const pickupEvent = await sse.waitFor((e) => e.type === "status" && e.status === "PICKED_UP", { after: markPickup });
  assert.equal(pickupEvent.previous_status, "READY");
  assert.ok(pickupEvent.eta_seconds > 0);

  const dest = pickup.json.delivery;
  const toward = (f) => ({ lat: NEAR.lat + (dest.lat - NEAR.lat) * f, lng: NEAR.lng + (dest.lng - NEAR.lng) * f });
  const p1 = toward(0.2);
  const p2 = toward(0.8);
  const markLoc1 = sse.mark();
  assert.equal((await ping(nearestRider, p1.lat, p1.lng)).status, 200);
  const loc1 = await sse.waitFor((e) => e.type === "location" && Math.abs(e.rider_location.lat - p1.lat) < 1e-9, { after: markLoc1 });
  assert.equal(loc1.status, "PICKED_UP");
  assert.equal(loc1.rider_id, nearestRider.id);
  assert.ok(loc1.eta_seconds > 0);
  assert.ok(Math.abs(loc1.lat - p1.lat) < 1e-9 && Math.abs(loc1.lng - p1.lng) < 1e-9);

  const markLoc2 = sse.mark();
  assert.equal((await ping(nearestRider, p2.lat, p2.lng)).status, 200);
  const loc2 = await sse.waitFor((e) => e.type === "location" && Math.abs(e.rider_location.lat - p2.lat) < 1e-9, { after: markLoc2 });
  assert.ok(loc2.eta_seconds < loc1.eta_seconds, `ETA should fall as rider approaches: ${loc1.eta_seconds} -> ${loc2.eta_seconds}`);
  assert.ok(loc2.distance_remaining_km < loc1.distance_remaining_km);

  // Customer cannot mark picked up/delivered.
  const custPickup = await api(`/api/orders/${orderId}/status`, { method: "POST", token: customer.token, body: { status: "DELIVERED" } });
  assert.equal(custPickup.status, 403);

  const markDelivered = sse.mark();
  const delivered = await api(`/api/orders/${orderId}/status`, { method: "POST", token: nearestRider.token, body: { status: "DELIVERED" } });
  assert.equal(delivered.status, 200, delivered.text);
  assert.equal(delivered.json.status, "DELIVERED");
  assert.equal(delivered.json.eta_seconds, 0);
  const deliveredEvent = await sse.waitFor((e) => e.type === "status" && e.status === "DELIVERED", { after: markDelivered });
  assert.equal(deliveredEvent.eta_seconds, 0);
  await sse.close();

  const riderStatus = await api(`/api/riders/${nearestRider.id}`, { token: nearestRider.token });
  assert.equal(riderStatus.status, 200);
  assert.equal(riderStatus.json.active_orders, 0);
  assert.equal(riderStatus.json.available_capacity, 1);

  // WebSocket channel on the same URL returns the same snapshot payload.
  const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/api/orders/${orderId}/track?token=${encodeURIComponent(customer.token)}`);
  const wsEvents = [];
  const pong = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("WebSocket timeout")), 5000);
    ws.onerror = () => reject(new Error("WebSocket connection failed"));
    ws.onmessage = (ev) => {
      const data = JSON.parse(ev.data);
      wsEvents.push(data);
      if (data.type === "snapshot") {
        try {
          ws.send("ping");
        } catch {
          /* ignore */
        }
      }
      if (data.type === "pong") {
        clearTimeout(timer);
        resolve();
      }
    };
  });
  await pong;
  ws.close();
  const wsSnapshot = wsEvents.find((e) => e.type === "snapshot");
  assert.equal(wsSnapshot.order_id, orderId);
  assert.equal(wsSnapshot.status, "DELIVERED");
});

test("offer timeout re-offers to the next nearest rider and rejects late accepts", async () => {
  if (!LOCAL_SHORT_CLOCKS) {
    console.log("  (skipped: relies on local 2s offer clock; set clocks via env on external deployments)");
    return;
  }
  const actors = await resetAndActors({ riders: 3, restaurants: 1, customers: 1, rider_capacity: 1 });
  const customer = actors.customers[0];
  const restaurant = actors.restaurants[0];
  const [r0, r1, r2] = actors.riders; // created at the same point; move them into a known order
  await ping(r0, NEAR.lat + 0.001, NEAR.lng);
  await ping(r1, NEAR.lat + 0.004, NEAR.lng);
  await ping(r2, NEAR.lat + 0.008, NEAR.lng);

  const order = await readyOrder({ customer, restaurant, total: 18 });
  const orderId = order.id;

  const first = await poll(() => riderOffers(r0), (offers) => offers.some((o) => o.order_id === orderId), { label: "offer to r0" });
  const offer0 = first.find((o) => o.order_id === orderId);
  assert.ok(offer0);
  await sleep(250);
  assert.deepEqual(await riderOffers(r1), []);
  assert.deepEqual(await riderOffers(r2), []);

  // Before expiry the offer is still with r0 only.
  const stillFirst = await riderOffers(r0);
  assert.ok(stillFirst.some((o) => o.offer_id === offer0.offer_id));

  // After the 30s (2s in tests) window, r0's offer is gone and r1 has the next offer.
  const second = await poll(() => riderOffers(r1), (offers) => offers.some((o) => o.order_id === orderId), { timeout: 8000, label: "offer to r1 after timeout" });
  const offer1 = second.find((o) => o.order_id === orderId);
  assert.ok(offer1);
  assert.notEqual(offer1.offer_id, offer0.offer_id);
  assert.deepEqual(await riderOffers(r0), []);
  assert.deepEqual(await riderOffers(r2), []);

  // Late acceptance of the expired offer is rejected and does not steal r1's active offer.
  const late = await api(`/api/riders/${r0.id}/offers/${offer0.offer_id}/accept`, { method: "POST", token: r0.token });
  assert.equal(late.status, 409);
  assert.equal(late.json.code, "OFFER_EXPIRED");
  const orderMid = (await api(`/api/orders/${orderId}`, { token: customer.token })).json;
  assert.equal(orderMid.rider_id, null);
  assert.equal(orderMid.status, "READY");
  assert.ok((await riderOffers(r1)).some((o) => o.offer_id === offer1.offer_id));

  // Next timeout moves the offer to r2.
  const third = await poll(() => riderOffers(r2), (offers) => offers.some((o) => o.order_id === orderId), { timeout: 8000, label: "offer to r2 after second timeout" });
  const offer2 = third.find((o) => o.order_id === orderId);
  assert.ok(offer2);
  const accept2 = await api(`/api/riders/${r2.id}/offers/${offer2.offer_id}/accept`, { method: "POST", token: r2.token });
  assert.equal(accept2.status, 200, accept2.text);
  const finalOrder = (await api(`/api/orders/${orderId}`, { token: customer.token })).json;
  assert.equal(finalOrder.rider_id, r2.id);
  assert.equal(finalOrder.status, "READY");
});

test("rider capacity limits assignments and frees after delivery", async () => {
  const actors = await resetAndActors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 2 });
  const customer = actors.customers[0];
  const restaurant = actors.restaurants[0];
  const rider = actors.riders[0];
  assert.equal(rider.capacity, 2);

  const orders = [];
  for (let i = 0; i < 3; i++) orders.push(await readyOrder({ customer, restaurant, total: 10 + i }));
  const ids = orders.map((o) => o.id);

  // Only two offers can exist: active 0 + pending 2 = capacity 2.
  const offers = await poll(() => riderOffers(rider), (list) => list.length >= 2, { label: "two capacity offers" });
  assert.equal(offers.length, 2);
  await sleep(600);
  const offersAgain = await riderOffers(rider);
  assert.equal(offersAgain.length, 2, "third order must not be offered while rider has two pending offers");
  const offeredOrderIds = offersAgain.map((o) => o.order_id).sort();
  const waitOrderId = ids.find((id) => !offeredOrderIds.includes(id));
  assert.ok(waitOrderId);

  // Accept both (batch accept if dispatch grouped them, otherwise individually).
  const batchId = offersAgain[0].batch_id;
  if (batchId && offersAgain.every((o) => o.batch_id === batchId && o.batch_size === 2)) {
    const batchRes = await api(`/api/riders/${rider.id}/batches/${batchId}/accept`, { method: "POST", token: rider.token });
    assert.equal(batchRes.status, 200, batchRes.text);
    assert.equal(batchRes.json.order_ids.length, 2);
  } else {
    for (const offer of offersAgain) {
      const res = await api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { method: "POST", token: rider.token });
      assert.equal(res.status, 200, res.text);
    }
  }
  let riderState = (await api(`/api/riders/${rider.id}`, { token: rider.token })).json;
  assert.equal(riderState.active_orders, 2);
  assert.equal(riderState.available_capacity, 0);

  // While full, the third order stays unassigned and unoffered.
  await sleep(800);
  assert.deepEqual(await riderOffers(rider), []);
  assert.equal((await api(`/api/orders/${waitOrderId}`, { token: customer.token })).json.rider_id, null);

  // Deliver one of the two carried orders; capacity frees and the waiting order is offered.
  const pickedOrderId = offeredOrderIds[0];
  assert.equal((await api(`/api/orders/${pickedOrderId}/status`, { method: "POST", token: rider.token, body: { status: "PICKED_UP" } })).status, 200);
  assert.equal((await api(`/api/orders/${pickedOrderId}/status`, { method: "POST", token: rider.token, body: { status: "DELIVERED" } })).status, 200);
  const newOffers = await poll(() => riderOffers(rider), (list) => list.some((o) => o.order_id === waitOrderId), { timeout: 9000, label: "waiting order offer after delivery" });
  const waitOffer = newOffers.find((o) => o.order_id === waitOrderId);
  const waitAccept = await api(`/api/riders/${rider.id}/offers/${waitOffer.offer_id}/accept`, { method: "POST", token: rider.token });
  assert.equal(waitAccept.status, 200, waitAccept.text);
  riderState = (await api(`/api/riders/${rider.id}`, { token: rider.token })).json;
  assert.equal(riderState.active_orders, 2);
});

test("silent riders go offline after the threshold and are skipped until they ping again", async () => {
  if (!LOCAL_SHORT_CLOCKS) {
    console.log("  (skipped: relies on local 6s offline clock)");
    return;
  }
  const actors = await resetAndActors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 1 });
  const customer = actors.customers[0];
  const restaurant = actors.restaurants[0];
  const rider = actors.riders[0];

  const online0 = (await api(`/api/riders/${rider.id}`, { token: rider.token })).json;
  assert.equal(online0.online, true);
  await sleep(6500);
  const offline = (await api(`/api/riders/${rider.id}`, { token: rider.token })).json;
  assert.equal(offline.online, false);
  assert.equal(offline.status, "OFFLINE");
  const offlineLocation = (await api(`/api/riders/${rider.id}/location`, { token: rider.token })).json;
  assert.equal(offlineLocation.online, false);

  // READY order must not be offered to an offline rider.
  const order = await readyOrder({ customer, restaurant, total: 14 });
  await sleep(1500);
  assert.deepEqual(await riderOffers(rider), []);
  assert.equal((await api(`/api/orders/${order.id}`, { token: customer.token })).json.rider_id, null);

  // A new ping marks the rider online and wakes the waiting order.
  const revive = await ping(rider, NEAR.lat + 0.002, NEAR.lng);
  assert.equal(revive.status, 200);
  assert.equal(revive.json.was_offline, true);
  assert.ok(revive.json.queued_orders >= 1);
  const offers = await poll(() => riderOffers(rider), (list) => list.some((o) => o.order_id === order.id), { timeout: 8000, label: "offer after rider returns online" });
  const offer = offers.find((o) => o.order_id === order.id);
  const accepted = await api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { method: "POST", token: rider.token });
  assert.equal(accepted.status, 200, accepted.text);
  const status = (await api(`/api/riders/${rider.id}`, { token: rider.token })).json;
  assert.equal(status.online, true);
  assert.equal(status.active_orders, 1);
});

test("batching two READY orders from one restaurant on one rider route", async () => {
  const actors = await resetAndActors({ riders: 1, restaurants: 1, customers: 2, rider_capacity: 2 });
  const customer = actors.customers[0];
  const restaurant = actors.restaurants[0];
  const rider = actors.riders[0];

  // Build both orders up to ACCEPTED first, then make both READY together so the alarm sees both.
  const prepared = [];
  for (let i = 0; i < 2; i++) {
    const created = await createOrder(customer.token, restaurant.id, { total: 12 + i }, `batch-${i}`);
    assert.equal(created.status, 201);
    assert.equal((await payOrder(created.json.id, 12 + i)).res.status, 200);
    const acc = await api(`/api/orders/${created.json.id}/status`, { method: "POST", token: restaurant.token, body: { status: "ACCEPTED" } });
    assert.equal(acc.status, 200);
    prepared.push(created.json.id);
  }
  const readyResults = await Promise.all(
    prepared.map((id) => api(`/api/orders/${id}/status`, { method: "POST", token: restaurant.token, body: { status: "READY" } })),
  );
  for (const r of readyResults) assert.equal(r.status, 200);

  const offers = await poll(() => riderOffers(rider), (list) => list.length === 2, { label: "two offers for one rider" });
  await sleep(350);
  const latest = await poll(() => riderOffers(rider), (list) => list.length === 2, { label: "stable two offers" });
  void offers;
  const batchIds = new Set(latest.map((o) => o.batch_id).filter(Boolean));
  assert.equal(batchIds.size, 1, `expected both offers to share a batch id: ${JSON.stringify(latest)}`);
  const batchId = [...batchIds][0];
  assert.ok(latest.every((o) => o.batch_size === 2 && o.batch_id === batchId));
  assert.deepEqual(latest.map((o) => o.route_sequence).sort(), [1, 2]);

  const batchAccept = await api(`/api/riders/${rider.id}/batches/${batchId}/accept`, { method: "POST", token: rider.token });
  assert.equal(batchAccept.status, 200, batchAccept.text);
  assert.equal(batchAccept.json.order_ids.length, 2);
  assert.deepEqual([...batchAccept.json.order_ids].sort(), [...prepared].sort());
  for (const orderId of prepared) {
    const o = (await api(`/api/orders/${orderId}`, { token: customer.token })).json;
    assert.equal(o.rider_id, rider.id);
    assert.equal(o.batch_id, batchId);
    assert.equal(o.batch_size, 2);
    assert.ok([1, 2].includes(o.route_sequence));
  }
  const secondBatchAccept = await api(`/api/riders/${rider.id}/batches/${batchId}/accept`, { method: "POST", token: rider.token });
  assert.equal(secondBatchAccept.status, 409);
  // Both orders remain individually deliverable and update capacity independently.
  let active = (await api(`/api/riders/${rider.id}`, { token: rider.token })).json.active_orders;
  assert.equal(active, 2);
  const firstId = batchAccept.json.order_ids[0];
  await api(`/api/orders/${firstId}/status`, { method: "POST", token: rider.token, body: { status: "PICKED_UP" } });
  await api(`/api/orders/${firstId}/status`, { method: "POST", token: rider.token, body: { status: "DELIVERED" } });
  active = (await api(`/api/riders/${rider.id}`, { token: rider.token })).json.active_orders;
  assert.equal(active, 1);
});

test("surge-aware assignment: live quotes, payout priority and surge pay on offers", async () => {
  const actors = await resetAndActors({ riders: 1, restaurants: 1, customers: 1, rider_capacity: 1 });
  const customer = actors.customers[0];
  const restaurant = actors.restaurants[0];
  const rider = actors.riders[0];

  // No demand yet → normal multiplier, 1 free slot; quote a total of 200 for a 40 base payout.
  const initial = await api(`/api/surge?lat=${NEAR.lat}&lng=${NEAR.lng}&total=200`);
  assert.equal(initial.status, 200, initial.text);
  assert.equal(initial.json.enabled, true);
  assert.equal(initial.json.multiplier, 1);
  assert.equal(initial.json.level, "NORMAL");
  assert.equal(initial.json.demand_orders, 0);
  assert.equal(initial.json.supply_slots, 1);
  assert.equal(initial.json.rider_payout, 40);
  assert.equal(initial.json.fee, 0);
  assert.match(initial.headers.get("x-ratelimit-limit") || "", /^\d+$/);
  assert.equal(initial.headers.get("x-ratelimit-bucket"), "surge_read");

  async function prepOrder(total, suffix) {
    const created = await createOrder(customer.token, restaurant.id, { total }, `surge-${suffix}-${Date.now()}`);
    assert.equal(created.status, 201, created.text);
    assert.equal(created.json.total, total, "surge must never rewrite the base total");
    const paid = await payOrder(created.json.id, total);
    assert.equal(paid.res.status, 200, paid.res.text);
    const accepted = await api(`/api/orders/${created.json.id}/status`, { method: "POST", token: restaurant.token, body: { status: "ACCEPTED" } });
    assert.equal(accepted.status, 200, accepted.text);
    return created.json.id;
  }
  const lowId = await prepOrder(10, "low");
  const highId = await prepOrder(200, "high");

  // Two paid unassigned orders (10 and 200) compete for one free rider slot: 2.0 ratio → 1.25x.
  const live = await api(`/api/surge?lat=${NEAR.lat}&lng=${NEAR.lng}&total=200`);
  assert.equal(live.status, 200, live.text);
  assert.equal(live.json.demand_orders, 2);
  assert.equal(live.json.supply_slots, 1);
  assert.equal(live.json.ratio, 2);
  assert.equal(live.json.multiplier, 1.25);
  assert.equal(live.json.level, "ELEVATED");
  assert.equal(live.json.fee, 50);
  assert.equal(live.json.total_with_surge, 250);
  assert.equal(live.json.base_rider_payout, 40);
  assert.equal(live.json.rider_payout, 50);
  assert.equal(live.json.surge_bonus, 10);

  // Both READY together. High payout (200) must be offered before low payout (10) despite the tie.
  const [lowReady, highReady] = await Promise.all([
    api(`/api/orders/${lowId}/status`, { method: "POST", token: restaurant.token, body: { status: "READY" } }),
    api(`/api/orders/${highId}/status`, { method: "POST", token: restaurant.token, body: { status: "READY" } }),
  ]);
  assert.equal(lowReady.status, 200, lowReady.text);
  assert.equal(highReady.status, 200, highReady.text);
  assert.equal(highReady.json.total, 200);
  assert.equal(lowReady.json.total, 10);
  assert.equal(highReady.json.surge.multiplier, 1.25);
  assert.equal(highReady.json.surge.rider_payout, 50);
  assert.equal(lowReady.json.surge.rider_payout, 2.5);

  const offers = await poll(() => riderOffers(rider), (list) => list.length > 0, { label: "surge-prioritized offer" });
  const firstOffer = offers[0];
  assert.equal(firstOffer.order_id, highId, "higher surge-adjusted payout order must win the scarce rider first");
  assert.equal(firstOffer.order_status, "READY");
  assert.equal(firstOffer.surge_multiplier, 1.25);
  assert.equal(firstOffer.surge_level, "ELEVATED");
  assert.equal(firstOffer.base_payout, 40);
  assert.equal(firstOffer.rider_payout, 50);
  assert.equal(firstOffer.surge_bonus, 10);
  await sleep(350);
  const stillOnlyHigh = await riderOffers(rider);
  assert.ok(stillOnlyHigh.every((o) => o.order_id === highId));
  const lowWaiting = (await api(`/api/orders/${lowId}`, { token: customer.token })).json;
  assert.equal(lowWaiting.rider_id, null);
  assert.equal(lowWaiting.status, "READY");

  const accepted = await api(`/api/riders/${rider.id}/offers/${firstOffer.offer_id}/accept`, { method: "POST", token: rider.token });
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(accepted.json.order.id, highId);
  assert.equal(accepted.json.order.surge_multiplier, 1.25);
  assert.equal(accepted.json.order.surge_fee, 50);
  assert.equal(accepted.json.order.total_with_surge, 250);
  assert.equal(accepted.json.order.rider_payout, 50);

  // Deliver the high order; capacity frees and the waiting low order is offered at normal 1.0x surge.
  assert.equal((await api(`/api/orders/${highId}/status`, { method: "POST", token: rider.token, body: { status: "PICKED_UP" } })).status, 200);
  assert.equal((await api(`/api/orders/${highId}/status`, { method: "POST", token: rider.token, body: { status: "DELIVERED" } })).status, 200);
  const nextOffers = await poll(() => riderOffers(rider), (list) => list.some((o) => o.order_id === lowId), { timeout: 9000, label: "low order after capacity frees" });
  const lowOffer = nextOffers.find((o) => o.order_id === lowId);
  assert.equal(lowOffer.surge_multiplier, 1);
  assert.equal(lowOffer.surge_level, "NORMAL");
  assert.equal(lowOffer.base_payout, 2);
  assert.equal(lowOffer.rider_payout, 2);
  assert.equal(lowOffer.surge_bonus, 0);
  const lowAccepted = await api(`/api/riders/${rider.id}/offers/${lowOffer.offer_id}/accept`, { method: "POST", token: rider.token });
  assert.equal(lowAccepted.status, 200, lowAccepted.text);
  assert.equal(lowAccepted.json.order.total, 10);
  assert.equal(lowAccepted.json.order.rider_payout, 2);

  // Bad coordinates are rejected consistently.
  assert.equal((await api("/api/surge?lat=91&lng=0")).status, 400);
  assert.equal((await api("/api/surge?lat=12&lng=0&radius_km=0")).status, 400);
  assert.equal((await api("/api/surge?lat=12&lng=0&total=-1")).status, 400);
});

test("multi-city shards are isolated and city summaries route directly", async () => {
  const cityA = "blr-test";
  const cityB = "del-test";
  const nearA = { lat: 12.9716, lng: 77.5946 };
  const nearB = { lat: 28.6139, lng: 77.209 };
  const inCity = (city) => ({ "X-City-Id": city });

  for (const city of [cityA, cityB]) {
    const reset = await api("/api/eval/reset", { method: "POST", headers: inCity(city) });
    assert.equal(reset.status, 200, reset.text);
  }
  const evalA = await api("/api/eval/actors", { method: "POST", headers: inCity(cityA), body: { riders: 1, restaurants: 1, customers: 1, near: nearA, rider_capacity: 1 } });
  const evalB = await api("/api/eval/actors", { method: "POST", headers: inCity(cityB), body: { riders: 1, restaurants: 1, customers: 1, near: nearB, rider_capacity: 1 } });
  assert.equal(evalA.status, 200, evalA.text);
  assert.equal(evalB.status, 200, evalB.text);
  assert.equal(evalA.headers.get("x-city-id"), cityA);
  assert.equal(evalB.headers.get("x-city-id"), cityB);
  const a = evalA.json;
  const b = evalB.json;

  async function cityReadyOrder(city, actors, total, key) {
    const headers = inCity(city);
    const created = await api("/api/orders", { method: "POST", token: actors.customers[0].token, headers: { ...headers, "Idempotency-Key": key }, body: { restaurant_id: actors.restaurants[0].id, total } });
    assert.equal(created.status, 201, created.text);
    const event = { id: `evt_${city}_${Date.now()}`, type: "payment.succeeded", data: { order_id: created.json.id, amount: total } };
    const signed = signWebhook(event);
    const paid = await api("/api/payments/webhook", { method: "POST", headers: { ...headers, "X-Signature": signed.header, "Content-Type": "application/json" }, rawBody: signed.rawBody });
    assert.equal(paid.status, 200, paid.text);
    for (const status of ["ACCEPTED", "READY"]) {
      const res = await api(`/api/orders/${created.json.id}/status`, { method: "POST", token: actors.restaurants[0].token, headers, body: { status } });
      assert.equal(res.status, 200, res.text);
    }
    return created.json.id;
  }
  const orderA = await cityReadyOrder(cityA, a, 21, `city-a-${Date.now()}`);
  const orderB = await cityReadyOrder(cityB, b, 22, `city-b-${Date.now()}`);

  const offerA = await poll(
    async () => (await api(`/api/riders/${a.riders[0].id}/offers`, { token: a.riders[0].token, headers: inCity(cityA) })).json.offers,
    (list) => list.some((o) => o.order_id === orderA),
    { label: "city A offer" },
  );
  const offerB = await poll(
    async () => (await api(`/api/riders/${b.riders[0].id}/offers`, { token: b.riders[0].token, headers: inCity(cityB) })).json.offers,
    (list) => list.some((o) => o.order_id === orderB),
    { label: "city B offer" },
  );
  assert.ok(offerA.every((o) => o.order_id === orderA));
  assert.ok(offerB.every((o) => o.order_id === orderB));
  assert.ok(!offerA.some((o) => o.order_id === orderB));
  assert.ok(!offerB.some((o) => o.order_id === orderA));

  // Actor IDs only exist in their own city: same token + order id in the wrong city is a 404, not cross-city access.
  const wrongCityOrder = await api(`/api/orders/${orderA}`, { token: a.customers[0].token, headers: inCity(cityB) });
  assert.equal(wrongCityOrder.status, 404);
  const rightCityOrder = await api(`/api/orders/${orderA}`, { token: a.customers[0].token, headers: inCity(cityA) });
  assert.equal(rightCityOrder.status, 200);
  assert.equal(rightCityOrder.headers.get("x-city-id"), cityA);

  // Direct city summary route bypasses the default city selection.
  const summaryA = await api(`/api/cities/${cityA}/summary`);
  const summaryB = await api(`/api/cities/${cityB}/summary`);
  assert.equal(summaryA.status, 200, summaryA.text);
  assert.equal(summaryB.status, 200, summaryB.text);
  assert.equal(summaryA.headers.get("x-city-id"), cityA);
  assert.equal(summaryA.json.city_id, cityA);
  assert.equal(summaryB.json.city_id, cityB);
  assert.equal(summaryA.json.orders.total, 1);
  assert.equal(summaryB.json.orders.total, 1);
  assert.equal(summaryA.json.riders.total, 1);
  assert.equal(summaryB.json.riders.total, 1);
  assert.equal(summaryA.json.features.surge_enabled, true);
  assert.equal(summaryA.json.features.rate_limit_enabled, true);

  // Query-parameter city selection also works (useful for EventSource URLs).
  const summaryViaQuery = await api(`/api/city/summary?city=${cityB}`);
  assert.equal(summaryViaQuery.status, 200, summaryViaQuery.text);
  assert.equal(summaryViaQuery.json.city_id, cityB);
  const surgeB = await api(`/api/surge?city=${cityB}&lat=${nearB.lat}&lng=${nearB.lng}`);
  assert.equal(surgeB.status, 200, surgeB.text);
  assert.equal(surgeB.json.demand_orders, 1);

  // Accepting in A must not change B.
  const acceptedA = await api(`/api/riders/${a.riders[0].id}/offers/${offerA.find((o) => o.order_id === orderA).offer_id}/accept`, { method: "POST", token: a.riders[0].token, headers: inCity(cityA) });
  assert.equal(acceptedA.status, 200, acceptedA.text);
  assert.equal((await api(`/api/orders/${orderA}`, { token: a.customers[0].token, headers: inCity(cityA) })).json.rider_id, a.riders[0].id);
  assert.equal((await api(`/api/orders/${orderB}`, { token: b.customers[0].token, headers: inCity(cityB) })).json.rider_id, null);

  // Invalid city ids fail closed with the standard error shape.
  const badPathCity = await api("/api/cities/Bad%20City/summary");
  assert.equal(badPathCity.status, 400);
  assert.equal(badPathCity.json.code, "INVALID_CITY_ID");
  const badHeaderCity = await api("/api/orders", { headers: { "X-City-Id": "Bad City" } });
  assert.equal(badHeaderCity.status, 400);
  assert.equal(badHeaderCity.json.code, "INVALID_CITY_ID");

  for (const city of [cityA, cityB]) {
    assert.equal((await api("/api/eval/reset", { method: "POST", headers: inCity(city) })).status, 200);
  }
});

test("AI support answers only from real order data and ops can classify delays", async () => {
  const actors = await resetAndActors({ riders: 0, restaurants: 1, customers: 2, rider_capacity: 2 });
  const customer = actors.customers[0];
  const otherCustomer = actors.customers[1];
  const restaurant = actors.restaurants[0];
  const order = await readyOrder({ customer, restaurant, total: 22 });
  const orderId = order.id;

  const where = await api("/api/support/ask", { method: "POST", token: customer.token, body: { order_id: orderId, question: "where is my order?" } });
  assert.equal(where.status, 200, where.text);
  assert.equal(where.json.grounded, true);
  assert.equal(where.json.intent, "where_is_my_order");
  assert.equal(where.json.status, "READY");
  assert.equal(where.json.order_id, orderId);
  assert.match(where.json.answer, /READY/);
  assert.match(where.json.answer, /waiting for a rider/i);
  assert.ok(where.json.tool_calls.length >= 4);
  assert.equal(where.json.tool_calls[0].tool, "get_order_status");
  assert.equal(where.json.tool_calls[0].result.status, "READY");
  assert.ok(where.json.tool_calls.some((t) => t.tool === "count_online_riders_near_restaurant"));
  assert.ok(where.json.tool_calls.every((t) => t.result));

  // "why is it late?" with zero riders online: reason comes from the nearby-rider tool, not invention.
  const why = await api("/api/support/ask", { method: "POST", body: { order_id: orderId, question: "why is it late?" } });
  assert.equal(why.status, 200, why.text);
  assert.equal(why.json.grounded, true);
  assert.equal(why.json.intent, "why_is_it_late");
  assert.equal(why.json.status, "READY");
  assert.equal(why.json.delay_reason, "NO_RIDER_AVAILABLE");
  assert.equal(why.json.at_risk, true);
  assert.match(why.json.answer, /READY/);
  assert.match(why.json.answer, /no eligible online rider/i);
  assert.ok(why.json.tool_calls.some((t) => t.tool === "classify_delay"));
  const classifyCall = why.json.tool_calls.find((t) => t.tool === "classify_delay");
  assert.equal(classifyCall.result.primary_reason, "NO_RIDER_AVAILABLE");
  assert.equal(classifyCall.result.facts.online_riders_in_radius, 0);
  assert.doesNotMatch(why.json.answer, /TRAFFIC|WEATHER/i);

  // Latest-order convenience with a customer token (no order_id).
  const latest = await api("/api/support/ask", { method: "POST", token: customer.token, body: { question: "where is my order?" } });
  assert.equal(latest.status, 200, latest.text);
  assert.equal(latest.json.order_id, orderId);

  // Ownership and input validation.
  const foreign = await api("/api/support/ask", { method: "POST", token: otherCustomer.token, body: { order_id: orderId, question: "where is my order?" } });
  assert.equal(foreign.status, 403);
  const missingOrder = await api("/api/support/ask", { method: "POST", body: { question: "where is my order?" } });
  assert.equal(missingOrder.status, 400);
  const unknownOrder = await api("/api/support/ask", { method: "POST", body: { order_id: "ord_missing", question: "where is my order?" } });
  assert.equal(unknownOrder.status, 404);
  const noQuestion = await api("/api/support/ask", { method: "POST", body: { order_id: orderId } });
  assert.equal(noQuestion.status, 400);

  // Ops classification endpoints (admin JWT).
  const admin = (await api("/api/auth/login", { method: "POST", body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } })).json.token;
  const denied = await api("/api/ops/delays", { token: customer.token });
  assert.equal(denied.status, 403);
  const overview = await api("/api/ops/delays", { token: admin });
  assert.equal(overview.status, 200, overview.text);
  const flagged = overview.json.delays.find((d) => d.order_id === orderId);
  assert.ok(flagged);
  assert.equal(flagged.primary_reason, "NO_RIDER_AVAILABLE");
  assert.equal(flagged.classification.at_risk, true);
  assert.ok(overview.json.summary.by_reason.NO_RIDER_AVAILABLE >= 1);

  const classifyByOrder = await api("/api/ops/delays/classify", { method: "POST", token: admin, body: { order_id: orderId } });
  assert.equal(classifyByOrder.status, 200, classifyByOrder.text);
  assert.equal(classifyByOrder.json.classification.primary_reason, "NO_RIDER_AVAILABLE");
  assert.ok(Array.isArray(classifyByOrder.json.classification.evidence));
  const classifyText = await api("/api/ops/delays/classify", { method: "POST", token: admin, body: { text: "Kitchen is out of stock, prep is slow" } });
  assert.equal(classifyText.status, 200);
  assert.equal(classifyText.json.classification.category, "RESTAURANT_PREP");
  const classifyNothing = await api("/api/ops/delays/classify", { method: "POST", token: admin, body: {} });
  assert.equal(classifyNothing.status, 400);
  const opsByCustomer = await api("/api/ops/delays/classify", { method: "POST", token: customer.token, body: { order_id: orderId } });
  assert.equal(opsByCustomer.status, 403);

  // A distinct wording still routes to the delay intent and stays grounded.
  const otherWording = await api("/api/support/ask", { method: "POST", token: customer.token, body: { order_id: orderId, question: "Why is my food taking so long?" } });
  assert.equal(otherWording.status, 200);
  assert.equal(otherWording.json.intent, "why_is_it_late");
  assert.equal(otherWording.json.delay_reason, "NO_RIDER_AVAILABLE");
});

test("dispatch races: 12 concurrent orders, 5 riders capacity 1, zero double assignment", async () => {
  const actors = await resetAndActors({ riders: 5, restaurants: 1, customers: 1, rider_capacity: 1 });
  const customer = actors.customers[0];
  const restaurant = actors.restaurants[0];
  const riders = actors.riders;
  // Spread riders slightly, all online.
  for (let i = 0; i < riders.length; i++) await ping(riders[i], NEAR.lat + 0.001 * (i + 1), NEAR.lng);

  const orderIds = [];
  for (let i = 0; i < 12; i++) {
    const created = await createOrder(customer.token, restaurant.id, { total: 10 + i }, `race-${i}`);
    assert.equal(created.status, 201);
    assert.equal((await payOrder(created.json.id, 10 + i)).res.status, 200);
    const acc = await api(`/api/orders/${created.json.id}/status`, { method: "POST", token: restaurant.token, body: { status: "ACCEPTED" } });
    assert.equal(acc.status, 200);
    orderIds.push(created.json.id);
  }
  const ready = await Promise.all(orderIds.map((id) => api(`/api/orders/${id}/status`, { method: "POST", token: restaurant.token, body: { status: "READY" } })));
  for (const r of ready) assert.equal(r.status, 200);

  const assignedTo = new Map(); // orderId -> riderId
  const active = new Map(riders.map((r) => [r.id, 0]));
  let delivered = 0;

  const deadline = Date.now() + 45000;
  while (delivered < orderIds.length && Date.now() < deadline) {
    const offerLists = await Promise.all(riders.map((r) => riderOffers(r)));
    const tasks = [];
    offerLists.forEach((offers, idx) => {
      const rider = riders[idx];
      for (const offer of offers) {
        if (assignedTo.has(offer.order_id)) continue;
        tasks.push(
          api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { method: "POST", token: rider.token }).then(async (res) => {
            if (res.status !== 200) {
              assert.equal(res.status, 409, `unexpected accept status ${res.status}: ${res.text}`);
              return;
            }
            const orderId = res.json.order_id;
            const riderId = res.json.rider_id;
            if (assignedTo.has(orderId)) {
              assert.equal(assignedTo.get(orderId), riderId, `DOUBLE ASSIGNMENT: ${orderId}`);
            } else {
              assignedTo.set(orderId, riderId);
            }
            active.set(riderId, (active.get(riderId) || 0) + 1);
            assert.ok(active.get(riderId) <= 1, `capacity exceeded for ${riderId}`);
          }),
        );
      }
    });
    await Promise.all(tasks);
    // Progress every assigned but not-yet-delivered order through pickup and delivery using its rider.
    for (const [orderId, riderId] of Array.from(assignedTo.entries())) {
      if (raceDelivered.has(orderId)) continue;
      const rider = riders.find((r) => r.id === riderId);
      const pickup = await api(`/api/orders/${orderId}/status`, { method: "POST", token: rider.token, body: { status: "PICKED_UP" } });
      if (pickup.status !== 200 && pickup.json?.code !== "ILLEGAL_TRANSITION") continue;
      const deliver = await api(`/api/orders/${orderId}/status`, { method: "POST", token: rider.token, body: { status: "DELIVERED" } });
      if (deliver.status === 200) {
        raceDelivered.add(orderId);
        active.set(riderId, active.get(riderId) - 1);
        delivered++;
      }
    }
    await sleep(120);
  }
  for (const id of orderIds) {
    const o = (await api(`/api/orders/${id}`, { token: customer.token })).json;
    assert.equal(o.status, "DELIVERED", `order ${id} not delivered (status ${o.status})`);
    assert.equal(assignedTo.get(id), o.rider_id);
  }
  assert.equal(assignedTo.size, orderIds.length);
  assert.equal(delivered, orderIds.length);
});

test("rate limiting returns 429 with Retry-After and X-RateLimit headers on login bucket", async () => {
  // resetAll clears rate_limits, so this scenario starts with an empty login window.
  await resetAndActors({ riders: 0, restaurants: 0, customers: 0 });
  for (let i = 1; i <= 60; i++) {
    const res = await api("/api/auth/login", { method: "POST", body: { email: ADMIN_EMAIL, password: "wrong-password" } });
    assert.equal(res.status, 401, `attempt ${i} should still reach the login handler: ${res.text}`);
    assert.equal(res.headers.get("x-ratelimit-limit"), "60");
    assert.equal(res.headers.get("x-ratelimit-bucket"), "login");
    assert.equal(res.headers.get("x-ratelimit-remaining"), String(60 - i));
  }
  const limited = await api("/api/auth/login", { method: "POST", body: { email: ADMIN_EMAIL, password: "wrong-password" } });
  assert.equal(limited.status, 429, limited.text);
  assert.equal(limited.json.code, "RATE_LIMITED");
  assert.equal(limited.json.error.code, "RATE_LIMITED");
  assert.equal(limited.json.error.details.bucket, "login");
  assert.ok(Number(limited.headers.get("retry-after")) >= 1 && Number(limited.headers.get("retry-after")) <= 60);
  assert.equal(limited.headers.get("x-ratelimit-limit"), "60");
  assert.equal(limited.headers.get("x-ratelimit-remaining"), "0");
  assert.equal(limited.headers.get("x-ratelimit-bucket"), "login");
  assert.ok(Number(limited.headers.get("x-ratelimit-reset")) > Math.floor(Date.now() / 1000));
  // Even the correct admin password is rejected while the IP is over the login bucket limit.
  const blockedValid = await api("/api/auth/login", { method: "POST", body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  assert.equal(blockedValid.status, 429);
});

// ---------------------------------------------------------------------------

let failed = 0;
try {
  await startServer();
  for (const t of tests) {
    raceDelivered.clear();
    const started = Date.now();
    try {
      await t.fn();
      passed++;
      console.log(`  ✓ ${t.name} (${Date.now() - started}ms)`);
    } catch (err) {
      failed++;
      console.error(`  ✗ ${t.name} (${Date.now() - started}ms)`);
      console.error(String(err?.stack || err).split("\n").slice(0, 12).map((l) => `    ${l}`).join("\n"));
    }
  }
} catch (err) {
  failed++;
  console.error("Integration harness failed:", err);
  if (serverLog) console.error(serverLog.slice(-3000));
} finally {
  await stopServer();
}

console.log(`\n${passed} passed, ${failed} failed${EXTERNAL ? ` (against ${BASE})` : ""}`);
process.exit(failed > 0 ? 1 : 0);
