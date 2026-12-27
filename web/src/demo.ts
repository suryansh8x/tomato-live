import {
  acceptBatch,
  acceptOffer,
  cancelOrder,
  createEvalActors,
  createOrder,
  declineOffer,
  fetchOffers,
  fetchSurge,
  payOrderDemo,
  postLocation,
  updateOrderStatus,
} from "./api";
import { cityPreset, nextDemoSpot } from "./cities";
import type { IconName } from "./components/Icon";
import {
  addActors,
  ensureAdmin,
  getState,
  setDemoRun,
  setSession,
  toast,
  toastError,
} from "./store";
import type { Actors, BasicActor, DemoKind, DemoLog, DemoResult, DemoRun, LatLng, Offer, Order, RiderActor } from "./types";
import {
  clamp,
  etaText,
  formatClock,
  haversineKm,
  loadValue,
  money,
  routePoint,
  round2,
  saveValue,
  shortId,
  sleep,
} from "./utils";

export interface ScenarioDef {
  kind: DemoKind;
  title: string;
  tagline: string;
  blurb: string;
  steps: string[];
  duration: string;
  accent: "tomato" | "amber" | "violet";
  icon: IconName;
}

export const SCENARIOS: ScenarioDef[] = [
  {
    kind: "journey",
    title: "Order journey",
    tagline: "Customer → kitchen → rider → door",
    blurb:
      "A real order goes end to end: idempotent creation, signed payment webhook, restaurant acceptance, queue-driven rider offer, and live rider pings that keep the ETA fresh.",
    steps: ["Seed actors", "Place order", "Capture payment", "Restaurant accepts", "Mark ready", "Rider offered", "Rider accepts", "Ride & track", "Delivered"],
    duration: "~10 sec",
    accent: "tomato",
    icon: "route",
  },
  {
    kind: "surge",
    title: "Surge squeeze",
    tagline: "Scarce riders, a wave of paid orders",
    blurb:
      "Paid orders pile up against a single rider slot. Surge climbs step by step, then two READY orders queue together so the surge-weighted priority picks who gets the rider first.",
    steps: ["Seed actors", "Measure baseline", "Flood paid orders", "Surge climbs", "Queue two READY orders", "Priority offer", "Deliver & clean up"],
    duration: "~8 sec",
    accent: "amber",
    icon: "flame",
  },
  {
    kind: "batch",
    title: "Double pickup",
    tagline: "Two orders, one batched route",
    blurb:
      "Two READY orders from the same kitchen land inside the dispatch coalescing window. A rider with two free slots gets one batch offer and delivers both stops on a single route.",
    steps: ["Seed actors", "Two paid orders", "Both READY", "Batched offer", "Accept batch", "Pick up both", "Deliver both"],
    duration: "~10 sec",
    accent: "violet",
    icon: "batch",
  },
];

export const MENU_COMBOS: Array<{ label: string; items: Array<{ name: string; qty: number; price: number }> }> = [
  {
    label: "Margherita & lemonade",
    items: [
      { name: "Wood-fired margherita", qty: 1, price: 13.5 },
      { name: "Sparkling lemonade", qty: 1, price: 3.5 },
    ],
  },
  {
    label: "Rigatoni & tiramisu",
    items: [
      { name: "Spicy rigatoni", qty: 1, price: 15 },
      { name: "Tiramisu", qty: 1, price: 7.5 },
    ],
  },
  {
    label: "Chicken parm & truffle fries",
    items: [
      { name: "Chicken parm", qty: 1, price: 16.5 },
      { name: "Truffle fries", qty: 1, price: 6 },
    ],
  },
  {
    label: "Garden pizza & burrata",
    items: [
      { name: "Truffle mushroom pizza", qty: 1, price: 19 },
      { name: "Burrata & heirloom tomato", qty: 1, price: 14 },
    ],
  },
  {
    label: "Family feast",
    items: [
      { name: "Wood-fired margherita", qty: 2, price: 13.5 },
      { name: "Garlic knots", qty: 2, price: 5 },
      { name: "Caesar salad", qty: 1, price: 9 },
      { name: "Tiramisu", qty: 2, price: 7.5 },
    ],
  },
];

export function comboTotal(index: number): number {
  const combo = MENU_COMBOS[index % MENU_COMBOS.length];
  return round2(combo.items.reduce((sum, item) => sum + item.price * item.qty, 0));
}

export interface ScenarioHooks {
  onOrder?: (info: { orderId: string; customerToken?: string; order?: Order; label?: string }) => void;
  onRider?: (rider: RiderActor) => void;
}

class ScenarioCancelled extends Error {
  constructor() {
    super("Scenario cancelled");
    this.name = "ScenarioCancelled";
  }
}

interface CancellationToken {
  cancelled: boolean;
}

let activeToken: CancellationToken | null = null;
let runSeq = 0;

export function isDemoRunning(): boolean {
  return getState().demoRun?.status === "running";
}

export function cancelDemoRun(): void {
  if (activeToken) {
    activeToken.cancelled = true;
    mutateRun(getState().demoRun?.id ?? -1, (draft) => {
      draft.logs.push({ t: Date.now(), text: "Cancellation requested — finishing the current call…", tone: "warn" });
    });
  }
}

function newKey(prefix = "ui"): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function emptyActors(): Actors {
  return { riders: [], restaurants: [], customers: [] };
}

function mutateRun(runId: number, mutate: (draft: DemoRun) => void): void {
  const current = getState().demoRun;
  if (!current || current.id !== runId) return;
  const draft: DemoRun = { ...current, logs: current.logs.slice(), result: current.result ? { ...current.result } : undefined };
  mutate(draft);
  setDemoRun(draft);
}

/** Merge freshly created actors into the saved list for a city, keeping lists bounded. */
function mergeActors(city: string, patch: Partial<Actors>): void {
  if (getState().city === city) {
    addActors(patch);
    return;
  }
  const stored = loadValue<Actors>(`tomato:actors:${city}`, emptyActors());
  const merged: Actors = {
    riders: [...(stored.riders ?? []), ...(patch.riders ?? [])].slice(-10),
    restaurants: [...(stored.restaurants ?? []), ...(patch.restaurants ?? [])].slice(-8),
    customers: [...(stored.customers ?? []), ...(patch.customers ?? [])].slice(-12),
  };
  saveValue(`tomato:actors:${city}`, merged);
}

interface SeedSpec {
  riders?: number;
  restaurants?: number;
  customers?: number;
  capacity?: number;
}

async function seedActors(city: string, at: LatLng, spec: SeedSpec): Promise<Actors> {
  const res = await createEvalActors(city, {
    riders: spec.riders ?? 1,
    restaurants: spec.restaurants ?? 1,
    customers: spec.customers ?? 1,
    rider_capacity: spec.capacity ?? 1,
    near: at,
  });
  return {
    riders: res.riders.map((rider) => ({ ...rider, capacity: rider.capacity ?? spec.capacity ?? 1, spot: { ...at } })),
    restaurants: res.restaurants,
    customers: res.customers,
  };
}

interface Ctx {
  runId: number;
  city: string;
  hooks: ScenarioHooks;
  alive(): void;
  step(index: number): void;
  log(text: string, tone?: DemoLog["tone"]): void;
  wait(ms: number): Promise<void>;
  patchResult(patch: Partial<DemoResult>): void;
}

async function placeAndPay(
  city: string,
  customerToken: string,
  restaurantId: string,
  comboIndex: number,
  prepSeconds = 120,
): Promise<{ draft: Order; order: Order }> {
  const combo = MENU_COMBOS[comboIndex % MENU_COMBOS.length];
  const draft = await createOrder(
    city,
    customerToken,
    { restaurant_id: restaurantId, items: combo.items, estimated_prep_seconds: prepSeconds },
    newKey("ord"),
  );
  const paid = await payOrderDemo(city, draft.id, draft.total);
  return { draft, order: paid.order ?? { ...draft, payment_status: "SUCCEEDED", paid: true, paid_amount: draft.total } };
}

async function rideAlong(
  ctx: Ctx,
  rider: { id: string; token: string },
  from: LatLng,
  to: LatLng,
  pings: number,
  stepMs: number,
  bow: number,
): Promise<LatLng> {
  let position = from;
  const total = Math.max(1, pings);
  for (let i = 1; i <= total; i++) {
    ctx.alive();
    position = routePoint(from, to, i / total, bow);
    await postLocation(ctx.city, rider.token, rider.id, Number(position.lat.toFixed(6)), Number(position.lng.toFixed(6)));
    if (i < total) await ctx.wait(stepMs);
  }
  return position;
}

/**
 * Poll a rider's pending offers until one matches. Any stale offers from earlier,
 * abandoned runs are cleared (or declined) so they cannot starve a fresh demo rider.
 */
async function waitForOffer(
  ctx: Ctx,
  rider: { id: string; token: string },
  predicate: (offer: Offer) => boolean,
  timeoutMs: number,
  label = "order",
): Promise<Offer> {
  const started = Date.now();
  let lastError: unknown = null;
  let cleared = false;
  while (Date.now() - started < timeoutMs) {
    ctx.alive();
    try {
      const res = await fetchOffers(ctx.city, rider.token, rider.id);
      const match = res.offers.find(predicate);
      if (match) return match;

      const foreign = res.offers.filter((o) => !predicate(o));
      if (foreign.length > 0 && !cleared) {
        cleared = true;
        const admin = await ensureAdmin();
        const seen = new Set<string>();
        for (const offer of foreign) {
          if (seen.has(offer.order_id)) continue;
          seen.add(offer.order_id);
          if (admin) {
            ctx.log(`Clearing a stale READY order ${shortId(offer.order_id)} that was holding this rider`, "warn");
            try {
              await cancelOrder(ctx.city, admin, offer.order_id, "Cleared stale order during demo");
            } catch {
              /* it may already be gone */
            }
          } else {
            try {
              await declineOffer(ctx.city, rider.token, rider.id, offer.offer_id);
            } catch {
              /* ignore */
            }
          }
        }
      }
    } catch (err) {
      lastError = err;
    }
    await ctx.wait(420);
  }
  const message = lastError instanceof Error ? lastError.message : `Timed out waiting for a dispatch offer on ${label}`;
  throw new Error(message);
}

async function waitForBatch(ctx: Ctx, rider: { id: string; token: string }, orderIds: string[], timeoutMs: number): Promise<Offer[]> {
  const started = Date.now();
  let best: Offer[] = [];
  while (Date.now() - started < timeoutMs) {
    ctx.alive();
    try {
      const res = await fetchOffers(ctx.city, rider.token, rider.id);
      const foreign = res.offers.filter((o) => !orderIds.includes(o.order_id));
      if (foreign.length > 0) {
        const admin = await ensureAdmin();
        const seen = new Set<string>();
        for (const offer of foreign) {
          if (seen.has(offer.order_id)) continue;
          seen.add(offer.order_id);
          try {
            if (admin) await cancelOrder(ctx.city, admin, offer.order_id, "Cleared stale order during demo");
            else await declineOffer(ctx.city, rider.token, rider.id, offer.offer_id);
          } catch {
            /* ignore */
          }
        }
      }
      const mine = res.offers.filter((o) => orderIds.includes(o.order_id));
      if (mine.length > 0) best = mine;
      const grouped = mine.filter((o) => o.batch_id);
      if (grouped.length >= 2) return grouped;
      if (mine.length >= orderIds.length) return mine;
      // A single unbatched offer that has been pending for a while means no merge is coming.
      if (mine.length === 1 && !mine[0].batch_id) {
        const createdAt = new Date(mine[0].created_at ?? Date.now()).getTime();
        if (Date.now() - createdAt > 1300) return mine;
      }
    } catch {
      /* transient poll error */
    }
    await ctx.wait(200);
  }
  return best;
}

function maybeSeedRiderSession(
  ctx: Ctx,
  rider: { id: string; token: string },
  capacity: number,
  spot: LatLng,
  source: "journey" | "batch" | "surge",
): void {
  const st = getState();
  if (st.city !== ctx.city) return;
  if (st.session.riderId) return;
  setSession({
    riderId: rider.id,
    riderToken: rider.token,
    riderCapacity: capacity,
    riderSpot: { lat: spot.lat, lng: spot.lng },
    riderSource: source,
  });
}

// ---------- Scenarios ----------

async function scenarioJourney(ctx: Ctx): Promise<void> {
  const { city, hooks } = ctx;
  const preset = cityPreset(city);
  const spot = nextDemoSpot(city);

  ctx.step(0);
  const actors = await seedActors(city, spot, { riders: 1, restaurants: 1, customers: 1, capacity: 1 });
  mergeActors(city, actors);
  const rider = actors.riders[0];
  const kitchen = actors.restaurants[0];
  const customer = actors.customers[0];
  hooks.onRider?.(rider);
  ctx.log(`Seeded rider, kitchen and customer in ${preset.label} at ${spot.lat.toFixed(4)}, ${spot.lng.toFixed(4)} · rider capacity 1`, "info");

  ctx.step(1);
  const comboIndex = 0;
  const combo = MENU_COMBOS[comboIndex];
  const draft = await createOrder(
    city,
    customer.token,
    { restaurant_id: kitchen.id, items: combo.items, estimated_prep_seconds: 90 },
    newKey("ord"),
  );
  ctx.log(`Order ${shortId(draft.id)} placed · ${combo.label} · ${money(draft.total)} · surge ${draft.surge_multiplier ?? 1}× at placement`, "info");
  ctx.patchResult({ orderId: draft.id, trackToken: customer.token, riderId: rider.id, riderToken: rider.token });
  hooks.onOrder?.({ orderId: draft.id, customerToken: customer.token, order: draft, label: "Journey order" });

  ctx.step(2);
  const paidRes = await payOrderDemo(city, draft.id, draft.total);
  const placed = paidRes.order ?? { ...draft, payment_status: "SUCCEEDED", paid: true, paid_amount: draft.total };
  ctx.log(`Payment captured through the signed webhook (t=…, v1=HMAC-SHA256) · ${money(draft.total)} · payment_status=SUCCEEDED`, "success");
  await ctx.wait(500);

  ctx.step(3);
  await updateOrderStatus(city, kitchen.token, placed.id, "ACCEPTED");
  ctx.log("Restaurant accepted the paid order — kitchen is cooking", "info");
  await ctx.wait(700);

  ctx.step(4);
  const ready = await updateOrderStatus(city, kitchen.token, placed.id, "READY");
  ctx.log(`Marked READY · dispatch job queued with priority ${money(ready.rider_payout ?? 0)} (surge ${ready.surge_multiplier ?? 1}×)`, "info");

  ctx.step(5);
  const offer = await waitForOffer(ctx, rider, (o) => o.order_id === placed.id, 14000, "the journey order");
  ctx.log(
    `Offer ${shortId(offer.offer_id)} sent to the rider · ${offer.expires_in_seconds ?? 30}s response window · payout ${money(offer.rider_payout)}${
      (offer.surge_multiplier ?? 1) > 1 ? ` · ${offer.surge_multiplier}× surge bonus ${money(offer.surge_bonus)}` : ""
    }`,
    "success",
  );

  ctx.step(6);
  const accepted = await acceptOffer(city, rider.token, rider.id, offer.offer_id);
  const assigned = accepted.order;
  ctx.log(`Rider accepted · order assigned at ${formatClock(assigned.assigned_at)} · capacity 1/1 in use`, "success");
  await ctx.wait(420);

  ctx.step(7);
  const pickup = { lat: spot.lat, lng: spot.lng };
  const dropoff = assigned.delivery ?? draft.delivery ?? spot;
  await postLocation(city, rider.token, rider.id, pickup.lat, pickup.lng);
  const picked = await updateOrderStatus(city, rider.token, placed.id, "PICKED_UP");
  ctx.log(`Picked up from the kitchen · ETA ${etaText(picked.eta_seconds ?? null)} · SSE tracking is now live for the customer`, "info");
  await ctx.wait(320);
  const pings = 9;
  const finalSpot = await rideAlong(ctx, rider, pickup, dropoff, pings, 600, 0.12);
  ctx.log(`Rode ${haversineKm(pickup, dropoff).toFixed(1)} km with ${pings} live pings — ETA and distance recomputed on every ping`, "info");

  ctx.step(8);
  await updateOrderStatus(city, rider.token, placed.id, "DELIVERED");
  ctx.log(
    `Delivered · customer paid ${money(placed.total)}${(placed.surge_fee ?? 0) > 0 ? ` + ${money(placed.surge_fee)} surge` : ""} · rider earned ${money(offer.rider_payout)}`,
    "success",
  );
  await ctx.wait(450);
  maybeSeedRiderSession(ctx, rider, 1, finalSpot, "journey");
  ctx.log("Journey complete — open it in Track, or ask Tomato AI about it.", "success");
}

async function scenarioSurge(ctx: Ctx): Promise<void> {
  const { city, hooks } = ctx;
  const spot = nextDemoSpot(city);

  ctx.step(0);
  const before = await fetchSurge(city, { lat: spot.lat, lng: spot.lng });
  const orderCount = clamp(Math.ceil((before.supply_slots + 1) * 4.25), 4, 14);
  const actors = await seedActors(city, spot, { riders: 1, restaurants: 1, customers: orderCount, capacity: 1 });
  mergeActors(city, actors);
  const rider = actors.riders[0];
  const kitchen = actors.restaurants[0];
  hooks.onRider?.(rider);
  ctx.log(`Baseline here: ${before.demand_orders} paid orders vs ${before.supply_slots} free slots → ${before.multiplier}× ${before.level}`, "info");
  ctx.log(`Seeded 1 rider (capacity 1), 1 kitchen and ${orderCount} customers`, "info");

  ctx.step(1);
  const base = await fetchSurge(city, { lat: spot.lat, lng: spot.lng });
  ctx.log(`Supply with the fresh rider online: ${base.supply_slots} free slot(s) · surge window ${Math.round(base.window_seconds / 60)} min`, "info");

  ctx.step(2);
  const created: Array<{ order: Order; customer: BasicActor; comboIndex: number }> = [];
  for (let i = 0; i < orderCount; i++) {
    ctx.alive();
    const comboIndex = i === orderCount - 1 ? MENU_COMBOS.length - 1 : i % 4;
    const customer = actors.customers[i];
    const { draft, order } = await placeAndPay(city, customer.token, kitchen.id, comboIndex);
    created.push({ order, customer, comboIndex });
    ctx.log(`Order ${String(i + 1).padStart(2, "0")}/${orderCount} paid · ${MENU_COMBOS[comboIndex].label} · ${money(draft.total)}`, "info");
    await ctx.wait(120);
  }
  ctx.alive();
  const big = created[created.length - 1];
  const small = created[0];
  ctx.patchResult({
    orderId: big.order.id,
    trackToken: big.customer.token,
    extraOrderIds: created.map((c) => c.order.id),
    riderId: rider.id,
    riderToken: rider.token,
  });
  hooks.onOrder?.({ orderId: big.order.id, customerToken: big.customer.token, order: big.order, label: "Priority order" });

  ctx.step(3);
  const peak = await fetchSurge(city, { lat: spot.lat, lng: spot.lng, total: 30 });
  ctx.log(
    `Surge climbed to ${peak.multiplier}× ${peak.level} · ${peak.demand_orders} paid orders vs ${peak.supply_slots} free slot(s)${peak.ratio !== null ? ` · ratio ${peak.ratio}` : ""}`,
    peak.multiplier > 1 ? "success" : "warn",
  );
  if (peak.multiplier > 1) {
    ctx.log(
      `On a ${money(30)} order that means a ${money((peak.total_with_surge ?? 30) - 30)} surge fee and ${money(peak.rider_payout)} rider payout instead of ${money(peak.base_rider_payout)}`,
      "info",
    );
  }

  ctx.step(4);
  await updateOrderStatus(city, kitchen.token, big.order.id, "ACCEPTED");
  await updateOrderStatus(city, kitchen.token, small.order.id, "ACCEPTED");
  const [bigReady, smallReady] = await Promise.all([
    updateOrderStatus(city, kitchen.token, big.order.id, "READY"),
    (async () => {
      await ctx.wait(60);
      return updateOrderStatus(city, kitchen.token, small.order.id, "READY");
    })(),
  ]);
  ctx.log(`Two READY orders entered the dispatch window together: ${money(smallReady.total)} (placed first) and ${money(bigReady.total)} (placed last)`, "info");
  ctx.log(`Queue priority = surge-adjusted payout → ${money(bigReady.rider_payout)} vs ${money(smallReady.rider_payout)}`, "info");

  ctx.step(5);
  const offer = await waitForOffer(ctx, rider, (o) => o.order_id === big.order.id || o.order_id === small.order.id, 13000, "a READY order");
  const bigWon = offer.order_id === big.order.id;
  ctx.log(
    bigWon
      ? `The rider was offered the ${money(bigReady.total)} order first · payout ${money(offer.rider_payout)} · ${offer.surge_multiplier}× surge`
      : `The rider was offered the ${money(smallReady.total)} order first — the larger order may have been taken by another rider`,
    bigWon ? "success" : "warn",
  );
  const accepted = await acceptOffer(city, rider.token, rider.id, offer.offer_id);
  ctx.log("Rider accepted the highest-priority offer", "success");
  await ctx.wait(320);

  ctx.step(6);
  const pickup = { lat: spot.lat, lng: spot.lng };
  const dropoff = accepted.order.delivery ?? spot;
  await updateOrderStatus(city, rider.token, accepted.order.id, "PICKED_UP");
  await ctx.wait(260);
  const finalSpot = await rideAlong(ctx, rider, pickup, dropoff, 6, 500, 0.1);
  await updateOrderStatus(city, rider.token, accepted.order.id, "DELIVERED");
  ctx.log(`Priority order delivered · rider earned ${money(offer.rider_payout)} on a ${money(offer.total ?? 0)} order`, "success");

  ctx.step(7);
  const admin = await ensureAdmin();
  let cancelled = 0;
  if (admin) {
    for (const entry of created) {
      if (entry.order.id === accepted.order.id) continue;
      try {
        await cancelOrder(city, admin, entry.order.id, "Surge scenario cleanup");
        cancelled++;
      } catch {
        /* order may already have been cancelled or picked up */
      }
    }
    ctx.log(`Cleaned up ${cancelled} queued demo order(s) to release demand`, "info");
  } else {
    ctx.log("Admin sign-in unavailable — leaving the remaining orders in the queue", "warn");
  }
  maybeSeedRiderSession(ctx, rider, 1, finalSpot, "surge");
  ctx.log("Surge scenario complete.", "success");
}

async function scenarioBatch(ctx: Ctx): Promise<void> {
  const { city, hooks } = ctx;
  const spot = nextDemoSpot(city);

  ctx.step(0);
  const actors = await seedActors(city, spot, { riders: 1, restaurants: 1, customers: 2, capacity: 2 });
  mergeActors(city, actors);
  const rider = actors.riders[0];
  const kitchen = actors.restaurants[0];
  hooks.onRider?.(rider);
  ctx.log("Seeded 1 rider with capacity 2, 1 kitchen and 2 customers", "info");

  ctx.step(1);
  const created: Array<{ order: Order; customer: BasicActor; comboIndex: number }> = [];
  for (let i = 0; i < 2; i++) {
    ctx.alive();
    const comboIndex = i;
    const customer = actors.customers[i];
    const { draft, order } = await placeAndPay(city, customer.token, kitchen.id, comboIndex);
    created.push({ order, customer, comboIndex });
    ctx.log(`Order ${i + 1}/2 paid · ${MENU_COMBOS[comboIndex].label} · ${money(draft.total)}`, "info");
    if (i === 0) {
      ctx.patchResult({
        orderId: draft.id,
        trackToken: customer.token,
        extraOrderIds: [draft.id],
        riderId: rider.id,
        riderToken: rider.token,
      });
      hooks.onOrder?.({ orderId: draft.id, customerToken: customer.token, order: draft, label: "Batch stop 1" });
    }
    await ctx.wait(180);
  }
  ctx.patchResult({ extraOrderIds: created.map((c) => c.order.id) });

  ctx.step(2);
  await updateOrderStatus(city, kitchen.token, created[0].order.id, "ACCEPTED");
  await updateOrderStatus(city, kitchen.token, created[1].order.id, "ACCEPTED");
  await Promise.all([
    updateOrderStatus(city, kitchen.token, created[0].order.id, "READY"),
    (async () => {
      await ctx.wait(70);
      await updateOrderStatus(city, kitchen.token, created[1].order.id, "READY");
    })(),
  ]);
  ctx.log("Both orders marked READY inside the 250 ms coalescing window", "info");

  ctx.step(3);
  const offerIds = created.map((c) => c.order.id);
  const offers = await waitForBatch(ctx, rider, offerIds, 12000);
  if (offers.length === 0) throw new Error("No dispatch offer arrived for the batched orders");
  const batchId = offers.find((o) => o.batch_id)?.batch_id ?? null;
  const combinedPayout = offers.reduce((sum, o) => sum + (o.rider_payout ?? 0), 0);
  ctx.log(
    batchId && offers.length >= 2
      ? `Batched offer ${shortId(batchId)}: ${offers.length} orders on one route · combined payout ${money(combinedPayout)}`
      : `Offer arrived without a batch (payout ${money(combinedPayout)})`,
    batchId && offers.length >= 2 ? "success" : "warn",
  );

  ctx.step(4);
  let acceptedOrders: Order[] = [];
  const payoutByOrder = new Map<string, number>();
  for (const o of offers) payoutByOrder.set(o.order_id, o.rider_payout ?? 0);
  if (batchId && offers.filter((o) => o.batch_id === batchId).length > 1) {
    const batch = await acceptBatch(city, rider.token, rider.id, batchId);
    acceptedOrders = batch.orders.slice();
    ctx.log(`Batch accepted atomically · ${batch.order_ids.length} stops · capacity 2/2 in use`, "success");
  } else {
    for (const o of offers) {
      const res = await acceptOffer(city, rider.token, rider.id, o.offer_id);
      acceptedOrders.push(res.order);
    }
    ctx.log("Accepted the offers one by one (the batch was not merged this run)", "warn");
  }
  acceptedOrders.sort((a, b) => (a.route_sequence ?? 1) - (b.route_sequence ?? 1));
  await ctx.wait(320);

  ctx.step(5);
  const pickup = { lat: spot.lat, lng: spot.lng };
  await postLocation(city, rider.token, rider.id, pickup.lat, pickup.lng);
  for (const order of acceptedOrders) {
    ctx.alive();
    await updateOrderStatus(city, rider.token, order.id, "PICKED_UP");
    await sleep(120);
  }
  ctx.log(`Picked up both orders from the kitchen · route stops ${acceptedOrders.map((o) => `#${o.route_sequence ?? "?"}`).join(" → ")}`, "info");
  await ctx.wait(320);

  ctx.step(6);
  let position = pickup;
  for (let i = 0; i < acceptedOrders.length; i++) {
    ctx.alive();
    const order = acceptedOrders[i];
    const dropoff = order.delivery ?? spot;
    position = await rideAlong(ctx, rider, position, dropoff, 6, 560, 0.12);
    await updateOrderStatus(city, rider.token, order.id, "DELIVERED");
    ctx.log(`Stop ${i + 1}/${acceptedOrders.length} delivered · ${shortId(order.id)} · +${money(payoutByOrder.get(order.id) ?? 0)}`, "success");
    if (i < acceptedOrders.length - 1) await ctx.wait(300);
  }
  await ctx.wait(380);
  maybeSeedRiderSession(ctx, rider, 2, position, "batch");
  ctx.log(`Batch complete · rider earned ${money(combinedPayout)} across two stops on one route`, "success");
}

/** Start one of the scripted backend scenarios. Only one can run at a time. */
export async function runScenario(kind: DemoKind, hooks: ScenarioHooks = {}): Promise<void> {
  const existing = getState().demoRun;
  if (existing?.status === "running") {
    toast({ title: "Scenario already running", text: "Cancel it or wait for it to finish first.", tone: "warn" });
    return;
  }
  const def = SCENARIOS.find((s) => s.kind === kind);
  if (!def) return;

  const city = getState().city;
  const token: CancellationToken = { cancelled: false };
  activeToken = token;
  const runId = ++runSeq;
  const run: DemoRun = {
    id: runId,
    kind,
    title: def.title,
    city,
    status: "running",
    steps: def.steps,
    stepIndex: 0,
    logs: [],
    startedAt: Date.now(),
  };
  setDemoRun(run);

  const ctx: Ctx = {
    runId,
    city,
    hooks,
    alive() {
      if (token.cancelled) throw new ScenarioCancelled();
    },
    step(index: number) {
      mutateRun(runId, (draft) => {
        draft.stepIndex = Math.min(def.steps.length - 1, Math.max(0, index));
      });
    },
    log(text: string, tone: DemoLog["tone"] = "info") {
      mutateRun(runId, (draft) => {
        draft.logs.push({ t: Date.now(), text, tone });
        if (draft.logs.length > 160) draft.logs.splice(0, draft.logs.length - 160);
      });
    },
    async wait(ms: number) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        ctx.alive();
        await sleep(Math.min(110, Math.max(1, end - Date.now())));
      }
      ctx.alive();
    },
    patchResult(patch: Partial<DemoResult>) {
      mutateRun(runId, (draft) => {
        draft.result = { ...(draft.result ?? {}), ...patch };
      });
    },
  };

  try {
    ctx.log(`Starting ${def.title} on shard “${city}”`, "action");
    if (kind === "journey") await scenarioJourney(ctx);
    else if (kind === "surge") await scenarioSurge(ctx);
    else await scenarioBatch(ctx);
    mutateRun(runId, (draft) => {
      draft.status = "done";
      draft.stepIndex = Math.max(0, def.steps.length - 1);
      draft.finishedAt = Date.now();
    });
  } catch (err) {
    if (err instanceof ScenarioCancelled) {
      mutateRun(runId, (draft) => {
        draft.status = "cancelled";
        draft.finishedAt = Date.now();
        draft.logs.push({ t: Date.now(), text: "Scenario cancelled.", tone: "warn" });
      });
      toast({ title: `${def.title} cancelled`, text: "Any orders already created stay in the city shard.", tone: "info" });
    } else {
      const message = err instanceof Error ? err.message : "Unexpected scenario error";
      mutateRun(runId, (draft) => {
        draft.status = "error";
        draft.finishedAt = Date.now();
        draft.logs.push({ t: Date.now(), text: message, tone: "error" });
      });
      toastError(err, `${def.title} failed`);
    }
  } finally {
    if (activeToken === token) activeToken = null;
  }
}

// ---------- Reusable demo helpers (Rider app & Lab) ----------

/** Create a fresh rider for the Rider app at its own spot near the city center. */
export async function createRiderForApp(city: string, capacity: number): Promise<RiderActor> {
  const spot = nextDemoSpot(city);
  const res = await createEvalActors(city, { riders: 1, rider_capacity: clamp(Math.round(capacity), 1, 5), near: spot });
  const created = res.riders[0];
  const actor: RiderActor = { ...created, capacity: created.capacity ?? capacity, spot };
  mergeActors(city, { riders: [actor] });
  if (getState().city === city) {
    setSession({
      riderId: actor.id,
      riderToken: actor.token,
      riderCapacity: actor.capacity,
      riderSpot: { ...spot },
      riderSource: "manual",
    });
  }
  return actor;
}

export interface SpawnedOrder {
  orderId: string;
  order: Order;
  customerToken: string;
  customerId: string;
  restaurantId: string;
  restaurantToken: string;
  label: string;
}

/**
 * Drop a paid, accepted, READY order right where the rider is standing so the nearest
 * rider is guaranteed to be the one watching the Rider app.
 */
export async function spawnReadyOrder(
  city: string,
  at: LatLng,
  opts: { combo?: number; prepSeconds?: number } = {},
): Promise<SpawnedOrder> {
  const res = await createEvalActors(city, { restaurants: 1, customers: 1, near: at });
  const kitchen = res.restaurants[0];
  const customer = res.customers[0];
  const comboIndex = opts.combo ?? Math.floor(Math.random() * MENU_COMBOS.length);
  const { draft, order } = await placeAndPay(city, customer.token, kitchen.id, comboIndex, opts.prepSeconds ?? 120);
  await updateOrderStatus(city, kitchen.token, draft.id, "ACCEPTED");
  await updateOrderStatus(city, kitchen.token, draft.id, "READY");
  return {
    orderId: draft.id,
    order,
    customerToken: customer.token,
    customerId: customer.id,
    restaurantId: kitchen.id,
    restaurantToken: kitchen.token,
    label: MENU_COMBOS[comboIndex].label,
  };
}

/** Create a demo order for the Lab's order composer without marking it READY. */
export async function placeDemoOrder(
  city: string,
  customerToken: string,
  restaurantId: string,
  comboIndex: number,
): Promise<Order> {
  const { order } = await placeAndPay(city, customerToken, restaurantId, comboIndex, 120);
  return order;
}
