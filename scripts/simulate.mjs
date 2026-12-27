#!/usr/bin/env node
/**
 * Tomato Live simulator (good-to-have G2).
 *
 * Creates `RIDERS` moving riders (pings every 5s), `CUSTOMERS`, `RESTAURANTS` and
 * `ORDERS` orders, pays each order through the signed webhook, advances it to READY,
 * accepts offers as riders and delivers every order. It continuously checks the two
 * hard invariants: an order is never assigned to two riders, and no rider ever carries
 * more than `rider_capacity` active orders.
 *
 * Usage:
 *   BASE_URL=http://127.0.0.1:8787 node scripts/simulate.mjs
 *   BASE_URL=https://tomato-live.example.workers.dev ORDERS=200 RIDERS=100 node scripts/simulate.mjs
 */
import crypto from "node:crypto";

const BASE = (process.env.BASE_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
const RIDERS = intEnv("RIDERS", 100);
const RESTAURANTS = intEnv("RESTAURANTS", 5);
const CUSTOMERS = intEnv("CUSTOMERS", 25);
const ORDERS = intEnv("ORDERS", 200);
const RIDER_CAPACITY = intEnv("RIDER_CAPACITY", 2);
const PING_INTERVAL_MS = intEnv("PING_INTERVAL_MS", 5000);
const POLL_INTERVAL_MS = intEnv("POLL_INTERVAL_MS", 1200);
const ORDER_CONCURRENCY = intEnv("ORDER_CONCURRENCY", 6);
const TIMEOUT_MS = intEnv("TIMEOUT_MS", 200000);
const RESET = process.env.RESET === "1";
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || "whsec_aiopen_r2_test";
const NEAR = { lat: Number(process.env.NEAR_LAT || 12.9716), lng: Number(process.env.NEAR_LNG || 77.5946) };
const RUN_ID = process.env.RUN_ID || `sim_${Date.now().toString(36)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function intEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

async function api(path, { method = "GET", token, body, headers = {}, timeout = 20000 } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON */
  }
  return { status: res.status, json, text };
}

function signWebhook(event) {
  const rawBody = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha256", SECRET).update(`${t}.${rawBody}`).digest("hex");
  return { rawBody, header: `t=${t},v1=${sig}` };
}

async function withRetry(fn, attempts = 4, baseDelayMs = 200) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      await sleep(baseDelayMs * 2 ** i);
    }
  }
  throw lastErr;
}

async function mapLimit(items, limit, worker) {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = index++;
      if (i >= items.length) return;
      await worker(items[i], i);
    }
  });
  await Promise.all(runners);
}

const summary = {
  base_url: BASE,
  run_id: RUN_ID,
  riders: RIDERS,
  orders_target: ORDERS,
  orders_created: 0,
  orders_paid: 0,
  orders_ready: 0,
  orders_assigned: 0,
  orders_delivered: 0,
  pings_sent: 0,
  offers_accepted: 0,
  accept_conflicts: 0,
  accepts_after_timeout: 0,
  double_assignments: 0,
  capacity_violations: 0,
  request_errors: 0,
  duration_seconds: 0,
};

const startedAt = Date.now();
const deadline = startedAt + TIMEOUT_MS;

function fatal(message) {
  console.error("SIMULATION FAILED:", message);
  console.error(JSON.stringify(summary, null, 2));
  process.exit(1);
}

async function main() {
  if (RESET) {
    const reset = await api("/api/eval/reset", { method: "POST" });
    if (reset.status !== 200) fatal(`reset failed: ${reset.status} ${reset.text}`);
  }

  const actorsRes = await withRetry(() =>
    api("/api/eval/actors", {
      method: "POST",
      body: { riders: RIDERS, restaurants: RESTAURANTS, customers: CUSTOMERS, near: NEAR, rider_capacity: RIDER_CAPACITY },
    }),
  );
  if (actorsRes.status !== 200) fatal(`eval actors failed: ${actorsRes.status} ${actorsRes.text}`);
  const { riders, restaurants, customers } = actorsRes.json;
  if (riders.length !== RIDERS || restaurants.length !== RESTAURANTS || customers.length !== CUSTOMERS) {
    fatal("eval actors returned unexpected counts");
  }
  console.log(`Seeded ${riders.length} riders (capacity ${RIDER_CAPACITY}), ${restaurants.length} restaurants, ${customers.length} customers at ${NEAR.lat},${NEAR.lng}`);

  // ---- Moving riders: random walk around NEAR, one ping per rider every 5 seconds ----
  const positions = new Map(riders.map((r, i) => [r.id, { lat: NEAR.lat + ((i % 10) - 5) * 0.0012, lng: NEAR.lng + ((Math.floor(i / 10) % 10) - 5) * 0.0012 }]));
  let pinging = true;
  const pingAll = async () => {
    await mapLimit(riders, 20, async (rider) => {
      const pos = positions.get(rider.id);
      // Random walk within ~2.5 km of NEAR so every rider stays inside the 10 km dispatch radius.
      pos.lat = Math.min(NEAR.lat + 0.022, Math.max(NEAR.lat - 0.022, pos.lat + (Math.random() - 0.5) * 0.0018));
      pos.lng = Math.min(NEAR.lng + 0.022, Math.max(NEAR.lng - 0.022, pos.lng + (Math.random() - 0.5) * 0.0018));
      try {
        const res = await api(`/api/riders/${rider.id}/location`, { method: "POST", token: rider.token, body: pos });
        if (res.status === 200) summary.pings_sent++;
        else summary.request_errors++;
      } catch {
        summary.request_errors++;
      }
    });
  };
  await pingAll();
  console.log(`Initial pings sent: ${summary.pings_sent}`);
  const pingLoop = (async () => {
    while (pinging) {
      await sleep(PING_INTERVAL_MS);
      if (!pinging) break;
      await pingAll();
    }
  })();

  // ---- Order pipeline: create -> signed payment webhook -> ACCEPTED -> READY ----
  const orderIds = [];
  const createAndAdvance = async (i) => {
    const customer = customers[i % customers.length];
    const restaurant = restaurants[i % restaurants.length];
    const total = Math.round((12 + Math.random() * 38) * 100) / 100;
    const key = `${RUN_ID}-order-${i}`;
    const created = await withRetry(() =>
      api("/api/orders", {
        method: "POST",
        token: customer.token,
        headers: { "Idempotency-Key": key },
        body: {
          restaurant_id: restaurant.id,
          total,
          items: [{ name: `Sim dish ${i % 7}`, qty: 1, price: total }],
        },
      }),
    );
    if (created.status !== 201) {
      summary.request_errors++;
      console.error(`order ${i} create failed: ${created.status} ${created.text.slice(0, 200)}`);
      return;
    }
    const orderId = created.json.id;
    orderIds.push(orderId);
    summary.orders_created++;
    orderToRider.set(orderId, new Map());

    const event = { id: `${RUN_ID}-pay-${i}`, type: "payment.succeeded", data: { order_id: orderId, amount: total } };
    const signed = signWebhook(event);
    const paid = await withRetry(async () => {
      const r = await api("/api/payments/webhook", {
        method: "POST",
        headers: { "X-Signature": signed.header },
        body: signed.rawBody,
      });
      if (r.status >= 500) throw new Error(`webhook ${r.status}`);
      return r;
    });
    if (paid.status === 200) summary.orders_paid++;
    else {
      summary.request_errors++;
      console.error(`order ${i} payment failed: ${paid.status} ${paid.text.slice(0, 200)}`);
      return;
    }

    const accepted = await withRetry(() =>
      api(`/api/orders/${orderId}/status`, { method: "POST", token: restaurant.token, body: { status: "ACCEPTED" } }),
    );
    if (accepted.status !== 200) {
      summary.request_errors++;
      console.error(`order ${i} ACCEPTED failed: ${accepted.status} ${accepted.text.slice(0, 200)}`);
      return;
    }
    const ready = await withRetry(() =>
      api(`/api/orders/${orderId}/status`, { method: "POST", token: restaurant.token, body: { status: "READY" } }),
    );
    if (ready.status === 200) summary.orders_ready++;
    else {
      summary.request_errors++;
      console.error(`order ${i} READY failed: ${ready.status} ${ready.text.slice(0, 200)}`);
    }
  };

  const orderToRider = new Map(); // orderId -> Map(riderId -> true)
  const assignedOrders = new Set();
  const deliveredOrders = new Set();
  const claimedOffers = new Set();
  const activeByRider = new Map(riders.map((r) => [r.id, 0]));

  await mapLimit(
    Array.from({ length: ORDERS }, (_, i) => i),
    ORDER_CONCURRENCY,
    (i) => createAndAdvance(i),
  );
  console.log(`Orders READY: ${summary.orders_ready}/${ORDERS}`);

  // ---- Riders poll offers every ~1.2s, accept, pick up and deliver in parallel ----
  let polling = true;
  const deliverOrder = async (rider, orderId) => {
    await sleep(250 + Math.random() * 500);
    const picked = await withRetry(() =>
      api(`/api/orders/${orderId}/status`, { method: "POST", token: rider.token, body: { status: "PICKED_UP" } }),
    );
    if (picked.status !== 200) {
      summary.request_errors++;
      return;
    }
    await sleep(250 + Math.random() * 500);
    const delivered = await withRetry(() =>
      api(`/api/orders/${orderId}/status`, { method: "POST", token: rider.token, body: { status: "DELIVERED" } }),
    );
    if (delivered.status === 200) {
      summary.orders_delivered++;
      deliveredOrders.add(orderId);
      activeByRider.set(rider.id, Math.max(0, (activeByRider.get(rider.id) || 0) - 1));
    } else {
      summary.request_errors++;
    }
  };

  const riderLoops = riders.map((rider) =>
    (async () => {
      while (polling && Date.now() < deadline) {
        if (deliveredOrders.size >= ORDERS && assignedOrders.size >= ORDERS) break;
        let offers = [];
        try {
          const res = await api(`/api/riders/${rider.id}/offers`, { token: rider.token });
          if (res.status === 200) offers = res.json.offers || [];
        } catch {
          summary.request_errors++;
        }
        for (const offer of offers) {
          if (claimedOffers.has(offer.offer_id)) continue;
          claimedOffers.add(offer.offer_id);
          try {
            const res = await api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { method: "POST", token: rider.token });
            if (res.status === 200) {
              const orderId = offer.order_id;
              const ridersForOrder = orderToRider.get(orderId) || new Map();
              orderToRider.set(orderId, ridersForOrder);
              ridersForOrder.set(rider.id, true);
              if (ridersForOrder.size > 1) summary.double_assignments++;
              if (!assignedOrders.has(orderId)) {
                assignedOrders.add(orderId);
                summary.orders_assigned++;
              }
              activeByRider.set(rider.id, (activeByRider.get(rider.id) || 0) + 1);
              if (activeByRider.get(rider.id) > RIDER_CAPACITY) summary.capacity_violations++;
              summary.offers_accepted++;
              void deliverOrder(rider, orderId);
            } else if (res.status === 409 && res.json?.code === "OFFER_EXPIRED") {
              summary.accepts_after_timeout++;
            } else if (res.status === 409) {
              summary.accept_conflicts++;
            } else {
              summary.request_errors++;
            }
          } catch {
            summary.request_errors++;
          }
        }
        await sleep(POLL_INTERVAL_MS);
      }
    })(),
  );

  // Progress log.
  const progress = setInterval(() => {
    console.log(
      `  t=${Math.round((Date.now() - startedAt) / 1000)}s pings=${summary.pings_sent} ready=${summary.orders_ready} accepted=${summary.orders_assigned} delivered=${summary.orders_delivered} errors=${summary.request_errors}`,
    );
  }, 5000);

  try {
    await Promise.all(riderLoops);
    // Give in-flight delivery pipelines a chance to finish after polling stops.
    const waitStart = Date.now();
    while (deliveredOrders.size < ORDERS && Date.now() - waitStart < 15000 && Date.now() < deadline + 15000) {
      await sleep(250);
    }
  } finally {
    polling = false;
    clearInterval(progress);
    pinging = false;
    await pingLoop.catch(() => {});
  }

  summary.duration_seconds = Math.round(((Date.now() - startedAt) / 1000) * 10) / 10;
  console.log("\nSimulation summary:");
  console.log(JSON.stringify(summary, null, 2));

  const ok =
    summary.double_assignments === 0 &&
    summary.capacity_violations === 0 &&
    summary.orders_delivered === ORDERS &&
    summary.orders_created === ORDERS &&
    summary.orders_paid === ORDERS &&
    summary.orders_ready === ORDERS;
  if (!ok) {
    console.error(`SIMULATION FAILED: delivered ${summary.orders_delivered}/${ORDERS}`);
    process.exit(1);
  }
  console.log(`SIMULATION PASSED: ${summary.orders_delivered}/${ORDERS} orders delivered by ${RIDERS} riders with zero double assignments and zero capacity violations.`);
}

main().catch((err) => fatal(err?.stack || String(err)));
