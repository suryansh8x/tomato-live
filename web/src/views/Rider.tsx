import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  ApiError,
  acceptBatch,
  acceptOffer,
  declineOffer,
  fetchOffers,
  fetchOrders,
  fetchRider,
  postLocation,
  serverNow,
  updateOrderStatus,
} from "../api";
import { Icon, type IconName } from "../components/Icon";
import { MapView, type MapMarker, type MapRoute } from "../components/MapView";
import { SurfaceHeader } from "../components/SurfaceHeader";
import { Avatar, CountdownRing, LiveDot, Spinner, StatusBadge, SurgeBadge, statusLabel } from "../components/ui";
import { cityPreset } from "../cities";
import { MENU_COMBOS, createRiderForApp, spawnReadyOrder } from "../demo";
import { useNow } from "../hooks";
import { setSession, toast, toastError, useApp } from "../store";
import type { LatLng, Offer, Order, OrderStatus, RiderActor } from "../types";
import {
  clamp,
  cx,
  etaText,
  formatClock,
  formatKm,
  greeting,
  haversineKm,
  loadValue,
  money,
  plural,
  remainingEta,
  saveValue,
  shortId,
  stepToward,
} from "../utils";

export function RiderView() {
  const { city, session } = useApp();
  const hasRider = Boolean(session.riderId && session.riderToken);
  if (!hasRider) return <RiderSetup city={city} />;
  return (
    <RiderConsole
      key={`${city}:${session.riderId}`}
      city={city}
      riderId={session.riderId!}
      riderToken={session.riderToken!}
      initialCapacity={session.riderCapacity ?? 2}
      initialSpot={session.riderSpot ?? null}
    />
  );
}

// ---------- Setup / landing ----------

function RiderSetup({ city }: { city: string }) {
  const { actors } = useApp();
  const preset = useMemo(() => cityPreset(city), [city]);
  const [capacity, setCapacity] = useState(2);
  const [creating, setCreating] = useState(false);
  const [selecting, setSelecting] = useState<string | null>(null);

  async function createRider(): Promise<void> {
    if (creating) return;
    setCreating(true);
    try {
      const actor = await createRiderForApp(city, capacity);
      toast({ title: "You're on the clock", text: `Rider ${shortId(actor.id)} created · capacity ${actor.capacity}`, tone: "success" });
    } catch (err) {
      toastError(err, "Could not create a rider");
    } finally {
      setCreating(false);
    }
  }

  async function rideAs(actor: RiderActor): Promise<void> {
    if (selecting) return;
    setSelecting(actor.id);
    try {
      let spot = actor.spot;
      if (!spot) {
        try {
          const info = await fetchRider(city, actor.token, actor.id);
          if (info.location) spot = { lat: info.location.lat, lng: info.location.lng };
        } catch {
          /* fall back to the city center */
        }
      }
      setSession({
        riderId: actor.id,
        riderToken: actor.token,
        riderCapacity: actor.capacity ?? 2,
        riderSpot: spot ?? preset.center,
        riderSource: "manual",
      });
    } finally {
      setSelecting(null);
    }
  }

  const saved = actors.riders.slice().reverse();
  const capacities: Array<{ value: number; title: string; hint: string }> = [
    { value: 1, title: "1 order", hint: "Single drop" },
    { value: 2, title: "2 orders", hint: "Batching" },
    { value: 3, title: "3 orders", hint: "Heavy load" },
  ];

  return (
    <div class="surface rider-landing">
      <SurfaceHeader tag="Rider app" view="rider" />
      <div class="surface-body rider-landing-body">
        <section class="rider-hero-grid">
          <div class="rider-hero-copy">
            <span class="eyebrow eyebrow-basil">
              <LiveDot tone="basil" /> Rider app
            </span>
            <h1 class="display display-xl">
              Earn on your own
              <br />
              <em>wheels.</em>
            </h1>
            <p class="lede lede-lg">
              Go online, receive real dispatch offers with 30-second countdowns, accept in one tap and watch each pickup and drop-off
              complete. Turn on auto-pilot and the whole shift runs itself.
            </p>

            <div class="card setup-card">
              <div class="setup-head">
                <h2>Start a demo shift</h2>
                <span class="lookup-shard mono">shard · {city}</span>
              </div>
              <p class="setup-copy">Pick how many orders your bike can carry. We'll create a rider near {preset.label}'s center and sign you in.</p>
              <div class="capacity-picker" role="radiogroup" aria-label="Rider capacity">
                {capacities.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={capacity === option.value}
                    class={cx("capacity-option", capacity === option.value && "is-active")}
                    onClick={() => setCapacity(option.value)}
                  >
                    <span class="capacity-pips" aria-hidden="true">
                      {[0, 1, 2].map((i) => (
                        <i key={i} class={cx(i < option.value && "is-on")} />
                      ))}
                    </span>
                    <strong>{option.title}</strong>
                    <small>{option.hint}</small>
                  </button>
                ))}
              </div>
              <button type="button" class="btn btn-primary btn-lg setup-submit" disabled={creating} onClick={() => void createRider()}>
                {creating ? <Spinner size={17} /> : <Icon name="bike" size={18} />}
                {creating ? "Saddling up…" : "Create rider & start shift"}
              </button>

              {saved.length > 0 && (
                <div class="saved-riders">
                  <span class="eyebrow">Or ride as a saved rider</span>
                  <ul>
                    {saved.slice(0, 4).map((actor) => (
                      <li key={actor.id}>
                        <span class="saved-rider-avatar">
                          <Icon name="bike" size={15} />
                        </span>
                        <span class="saved-rider-text">
                          <strong class="mono">Rider {shortId(actor.id)}</strong>
                          <small>capacity {actor.capacity ?? "—"}</small>
                        </span>
                        <button type="button" class="btn btn-surface btn-sm" disabled={selecting !== null} onClick={() => void rideAs(actor)}>
                          {selecting === actor.id ? <Spinner size={13} /> : null}
                          Ride
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <p class="lookup-foot">
                <Icon name="info" size={13} />
                Fresh rider? Drop test orders from inside the app, or place real ones from the dispatch console or Lab.
              </p>
            </div>
          </div>

          <div class="rider-preview" aria-hidden="true">
            <div class="offer-mock">
              <div class="offer-mock-top">
                <span class="offer-mock-label">
                  <LiveDot tone="tomato" /> New offer
                </span>
                <SurgeBadge multiplier={1.5} level="HIGH" size="sm" />
              </div>
              <div class="offer-mock-main">
                <div>
                  <small>You'll earn</small>
                  <strong class="mono">
                    $15.00
                    <i>incl. $5.00 surge</i>
                  </strong>
                  <span class="offer-mock-route">
                    <i class="om-dot om-dot-a" /> Kitchen · 0.4 km
                    <i class="om-line" />
                    <i class="om-dot om-dot-b" /> Drop-off · 2.1 km
                  </span>
                </div>
                <CountdownRing totalSeconds={30} remainingSeconds={24} size={72} stroke={5} />
              </div>
              <div class="offer-mock-actions">
                <span class="mock-btn mock-decline">Decline</span>
                <span class="mock-btn mock-accept">Accept delivery</span>
              </div>
              <p class="offer-mock-foot">
                <Icon name="clock" size={12} /> Offers expire after 30s · next rider is tried automatically
              </p>
            </div>
            <div class="rider-preview-chips">
              <span class="pv-chip-dark">
                <Icon name="batch" size={13} /> 2-stop batching
              </span>
              <span class="pv-chip-dark">
                <Icon name="radio" size={13} /> Live GPS pings
              </span>
              <span class="pv-chip-dark">
                <Icon name="zap" size={13} /> Auto-pilot
              </span>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}

// ---------- Rider console ----------

interface OfferGroup {
  key: string;
  batchId: string | null;
  offers: Offer[];
  primary: Offer;
}

function groupOffers(offers: Offer[]): OfferGroup[] {
  const groups = new Map<string, Offer[]>();
  for (const offer of offers) {
    const key = offer.batch_id ? `batch:${offer.batch_id}` : `offer:${offer.offer_id}`;
    const list = groups.get(key);
    if (list) list.push(offer);
    else groups.set(key, [offer]);
  }
  return Array.from(groups.entries())
    .map(([key, list]) => {
      const sorted = list.slice().sort((a, b) => (a.route_sequence ?? 1) - (b.route_sequence ?? 1));
      return { key, batchId: sorted[0].batch_id ?? null, offers: sorted, primary: sorted[0] };
    })
    .sort((a, b) => b.primary.expires_in_seconds! - a.primary.expires_in_seconds!);
}

interface ActivityRow {
  t: number;
  text: string;
  tone: "info" | "success" | "warn" | "error";
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function RiderConsole({
  city,
  riderId,
  riderToken,
  initialCapacity,
  initialSpot,
}: {
  city: string;
  riderId: string;
  riderToken: string;
  initialCapacity: number;
  initialSpot: LatLng | null;
}) {
  const preset = useMemo(() => cityPreset(city), [city]);
  const displayName = `Rider ${shortId(riderId)}`;
  const autoKey = `tomato:riderAuto:${riderId}`;
  const savedAuto = loadValue<{ autoAccept?: boolean; autoRide?: boolean; autoDemand?: boolean }>(autoKey, {});

  const [capacity, setCapacity] = useState(initialCapacity);
  const [online, setOnline] = useState(true);
  const [pos, setPos] = useState<LatLng>(initialSpot ?? preset.center);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [offerBusy, setOfferBusy] = useState<string | null>(null);
  const [busyOrder, setBusyOrder] = useState<string | null>(null);
  const [autoAccept, setAutoAccept] = useState(Boolean(savedAuto.autoAccept));
  const [autoRide, setAutoRide] = useState(Boolean(savedAuto.autoRide));
  const [autoDemand, setAutoDemand] = useState(Boolean(savedAuto.autoDemand));
  const [activity, setActivity] = useState<ActivityRow[]>([]);
  const [spawning, setSpawning] = useState(false);
  const [sentCount, setSentCount] = useState(0);
  const [onlineSince, setOnlineSince] = useState(() => serverNow());
  const [autoBlock, setAutoBlock] = useState<{ key: string; at: number } | null>(null);

  const now = useNow(250);
  const posRef = useRef(pos);
  posRef.current = pos;
  const offersRef = useRef(offers);
  offersRef.current = offers;
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const capacityRef = useRef(capacity);
  capacityRef.current = capacity;
  const offerBusyRef = useRef(false);
  const spawningRef = useRef(false);
  const actionLocksRef = useRef(new Set<string>());
  const riderGoneRef = useRef(false);
  const sessionBaselineRef = useRef<Set<string> | null>(null);

  const activeOrders = useMemo(
    () =>
      orders
        .filter((order) => order.rider_id === riderId && (order.status === "READY" || order.status === "PICKED_UP"))
        .sort((a, b) => Date.parse(a.assigned_at ?? a.created_at ?? "") - Date.parse(b.assigned_at ?? b.created_at ?? "")),
    [orders, riderId],
  );
  const activeOrdersRef = useRef(activeOrders);
  activeOrdersRef.current = activeOrders;

  const deliveredOrders = useMemo(
    () => orders.filter((order) => order.rider_id === riderId && order.status === "DELIVERED").sort((a, b) => Date.parse(b.delivered_at ?? "") - Date.parse(a.delivered_at ?? "")),
    [orders, riderId],
  );
  // Session stats count orders delivered after this console opened. Compare against the ids
  // already delivered on the first poll rather than timestamps, so browser/server clock skew
  // can never hide a fresh delivery.
  const baselineDelivered = sessionBaselineRef.current;
  const sessionDelivered = deliveredOrders.filter((order) => !(baselineDelivered?.has(order.id) ?? false));
  const sessionEarnings = sessionDelivered.reduce((sum, order) => sum + (order.rider_payout ?? 0), 0);
  const sessionCount = sessionDelivered.length;
  const sessionEarned = sessionEarnings;

  function pushActivity(text: string, tone: ActivityRow["tone"] = "info"): void {
    setActivity((prev) => [{ t: Date.now(), text, tone }, ...prev].slice(0, 8));
  }

  function handleRiderGone(): void {
    if (riderGoneRef.current) return;
    riderGoneRef.current = true;
    toast({
      title: "Rider not found in this shard",
      text: "The shard may have been reset. Create a fresh rider to keep riding.",
      tone: "warn",
    });
    switchRider();
  }

  function switchRider(): void {
    setSession({ riderId: undefined, riderToken: undefined, riderCapacity: undefined, riderSpot: undefined, riderSource: undefined });
  }

  // Persist automation switches per rider.
  useEffect(() => {
    saveValue(autoKey, { autoAccept, autoRide, autoDemand });
  }, [autoKey, autoAccept, autoRide, autoDemand]);

  // Initial sync: authoritative capacity + current backend location.
  useEffect(() => {
    let cancelled = false;
    fetchRider(city, riderToken, riderId)
      .then((info) => {
        if (cancelled) return;
        if (info.capacity) setCapacity(info.capacity);
        if (info.location && !initialSpot) {
          const next = { lat: info.location.lat, lng: info.location.lng };
          posRef.current = next;
          setPos(next);
        }
      })
      .catch((err) => {
        if (err instanceof ApiError && err.status === 404) handleRiderGone();
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [city, riderId, riderToken]);

  // Heartbeat + location pings (every 8s while online, plus an immediate ping when toggled on).
  useEffect(() => {
    if (!online) return;
    let cancelled = false;
    const ping = async () => {
      if (document.hidden) return;
      try {
        await postLocation(city, riderToken, riderId, round6(posRef.current.lat), round6(posRef.current.lng));
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) handleRiderGone();
      }
    };
    void ping();
    const timer = window.setInterval(ping, 8000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online, city, riderId, riderToken]);

  // Poll pending offers while online.
  useEffect(() => {
    if (!online) {
      setOffers([]);
      return;
    }
    let cancelled = false;
    const load = async () => {
      if (document.hidden) return;
      try {
        const res = await fetchOffers(city, riderToken, riderId);
        if (!cancelled) setOffers(res.offers);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) handleRiderGone();
      }
    };
    void load();
    const timer = window.setInterval(load, 1200);
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online, city, riderId, riderToken]);

  // Poll the rider's orders (active deliveries + history).
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (document.hidden) return;
      try {
        const res = await fetchOrders(city, riderToken, { limit: 20 });
        if (!cancelled) {
          if (sessionBaselineRef.current === null) {
            sessionBaselineRef.current = new Set(res.orders.filter((order) => order.status === "DELIVERED").map((order) => order.id));
          }
          setOrders(res.orders);
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) handleRiderGone();
      }
    };
    void load();
    const timer = window.setInterval(load, 2600);
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [city, riderId, riderToken]);

  async function acceptGroup(group: OfferGroup): Promise<boolean> {
    if (offerBusyRef.current) return false;
    offerBusyRef.current = true;
    setOfferBusy(group.key);
    try {
      const isBatch = Boolean(group.batchId && group.offers.length > 1);
      if (isBatch) {
        const res = await acceptBatch(city, riderToken, riderId, group.batchId!);
        setOrders((prev) => mergeOrders(prev, res.orders));
        pushActivity(`Batch accepted · ${plural(res.orders.length, "stop")}`, "success");
        toast({ title: "Batch accepted", text: `${plural(res.orders.length, "stop")} added · pick up at the kitchen`, tone: "success" });
      } else {
        const res = await acceptOffer(city, riderToken, riderId, group.primary.offer_id);
        setOrders((prev) => mergeOrders(prev, [res.order]));
        pushActivity(`Accepted delivery ${shortId(res.order.id)}`, "success");
        toast({ title: "Delivery accepted", text: `Pick up from the kitchen · ${money(group.primary.rider_payout ?? 0)} payout`, tone: "success" });
      }
      setOffers((prev) => prev.filter((o) => !group.offers.some((g) => g.offer_id === o.offer_id)));
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) handleRiderGone();
      toastError(err, "Could not accept the offer");
      setAutoBlock({ key: group.key, at: Date.now() });
      return false;
    } finally {
      offerBusyRef.current = false;
      setOfferBusy(null);
    }
  }

  async function declineGroup(group: OfferGroup): Promise<void> {
    if (offerBusyRef.current) return;
    offerBusyRef.current = true;
    setOfferBusy(group.key);
    try {
      for (const offer of group.offers) {
        try {
          await declineOffer(city, riderToken, riderId, offer.offer_id);
        } catch {
          /* it may have just expired */
        }
      }
      setOffers((prev) => prev.filter((o) => !group.offers.some((g) => g.offer_id === o.offer_id)));
      pushActivity(`Declined offer ${shortId(group.primary.order_id)}`, "warn");
    } finally {
      offerBusyRef.current = false;
      setOfferBusy(null);
    }
  }

  async function advanceOrder(order: Order, status: "PICKED_UP" | "DELIVERED"): Promise<boolean> {
    setBusyOrder(`${status}:${order.id}`);
    try {
      const updated = await updateOrderStatus(city, riderToken, order.id, status);
      setOrders((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
      pushActivity(`${shortId(order.id)} · ${status === "PICKED_UP" ? "picked up, heading to customer" : "delivered"}`, "success");
      if (status === "DELIVERED") {
        toast({
          title: "Delivered!",
          text: `${shortId(order.id)} complete · ${money(order.rider_payout ?? 0, order.currency)} earned`,
          tone: "success",
        });
      }
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) handleRiderGone();
      else toastError(err, "Could not update the delivery");
      return false;
    } finally {
      setBusyOrder(null);
    }
  }

  // Auto-pilot: accept the first offer after a short beat.
  useEffect(() => {
    if (!autoAccept || !online || offerBusy || offers.length === 0) return;
    const group = groupOffers(offers)[0];
    if (!group) return;
    if (activeOrders.length >= capacity) return;
    if (autoBlock && autoBlock.key === group.key && Date.now() - autoBlock.at < 4000) return;
    const timer = window.setTimeout(() => {
      void acceptGroup(group);
    }, 650);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoAccept, online, offers, offerBusy, capacity, activeOrders.length, autoBlock]);

  // Auto-pilot: ride toward the next stop and advance the order on arrival.
  const autoRideRef = useRef<() => void>(() => {});
  autoRideRef.current = () => {
    if (!onlineRef.current || document.hidden) return;
    const active = activeOrdersRef.current;
    if (active.length === 0) return;
    const target = active.find((o) => o.status === "PICKED_UP") ?? active.find((o) => o.status === "READY");
    if (!target) return;
    let dest: LatLng | null = null;
    let nextStatus: "PICKED_UP" | "DELIVERED" | null = null;
    if (target.status === "READY") {
      const lat = target.restaurant?.lat;
      const lng = target.restaurant?.lng;
      if (typeof lat !== "number" || typeof lng !== "number") return;
      dest = { lat, lng };
      nextStatus = "PICKED_UP";
    } else {
      dest = target.delivery ?? null;
      nextStatus = "DELIVERED";
    }
    if (!dest || !nextStatus) return;
    const current = posRef.current;
    const distance = haversineKm(current, dest);
    const threshold = nextStatus === "PICKED_UP" ? 0.045 : 0.07;
    if (distance <= threshold) {
      const lock = `${nextStatus}:${target.id}`;
      if (actionLocksRef.current.has(lock)) return;
      actionLocksRef.current.add(lock);
      void advanceOrder(target, nextStatus).then((ok) => {
        if (!ok) actionLocksRef.current.delete(lock);
      });
      return;
    }
    const { point } = stepToward(current, dest, 0.24);
    posRef.current = point;
    setPos(point);
    void postLocation(city, riderToken, riderId, round6(point.lat), round6(point.lng)).catch(() => {
      /* next heartbeat retries */
    });
  };

  useEffect(() => {
    if (!autoRide || !online) return;
    const timer = window.setInterval(() => autoRideRef.current(), 1150);
    return () => window.clearInterval(timer);
  }, [autoRide, online]);

  async function dropTestOrder(combo?: number): Promise<boolean> {
    if (spawningRef.current) return false;
    if (!onlineRef.current) {
      toast({ title: "You're offline", text: "Go online before dropping a test order so dispatch can reach you.", tone: "warn" });
      return false;
    }
    spawningRef.current = true;
    setSpawning(true);
    try {
      const result = await spawnReadyOrder(city, posRef.current, {
        combo: combo ?? Math.floor(Math.random() * MENU_COMBOS.length),
      });
      setSentCount((n) => n + 1);
      pushActivity(`Dropped ${result.label} order ${shortId(result.orderId)} nearby`, "info");
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not create a test order";
      pushActivity(message, "error");
      toastError(err, "Could not drop a test order");
      return false;
    } finally {
      spawningRef.current = false;
      setSpawning(false);
    }
  }

  // Auto-demand: keep dropping READY orders near the rider's current position.
  useEffect(() => {
    if (!autoDemand || !online) return;
    const timer = window.setInterval(() => {
      if (document.hidden || spawningRef.current) return;
      if (offersRef.current.length > 0 || activeOrdersRef.current.length >= capacityRef.current) return;
      void dropTestOrder();
    }, 7000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoDemand, online, city, riderId]);

  function toggleOnline(): void {
    if (online) {
      setOnline(false);
      setOffers([]);
      pushActivity("Went offline — heartbeats stopped", "warn");
    } else {
      setOnline(true);
      setOnlineSince(serverNow());
      pushActivity("Went online — heartbeats on", "success");
    }
  }

  const offerGroups = useMemo(() => groupOffers(offers), [offers]);
  const pendingOfferCount = offers.length;
  const loadUsed = activeOrders.length + pendingOfferCount;
  const onlineFor = Math.max(0, now - onlineSince);

  // ----- Map model -----
  const riderMarkers: MapMarker[] = [
    {
      id: "me",
      kind: "rider",
      lat: pos.lat,
      lng: pos.lng,
      label: displayName,
      sublabel: `${online ? "Online · you" : "Offline"} · ${preset.label}`,
      online,
      pulse: activeOrders.length > 0,
      selected: activeOrders.length === 0,
    },
  ];
  const riderRoutes: MapRoute[] = [];
  for (const order of activeOrders) {
    const rLat = order.restaurant?.lat;
    const rLng = order.restaurant?.lng;
    const drop = order.delivery ?? null;
    if (typeof rLat === "number" && typeof rLng === "number") {
      riderMarkers.push({
        id: `kitchen-${order.id}`,
        kind: "restaurant",
        lat: rLat,
        lng: rLng,
        tone: "amber",
        icon: "store",
        label: order.restaurant?.name || "Kitchen",
        sublabel: `Pickup · ${shortId(order.id)}`,
      });
    }
    if (drop) {
      riderMarkers.push({
        id: `drop-${order.id}`,
        kind: "dropoff",
        lat: drop.lat,
        lng: drop.lng,
        tone: order.status === "PICKED_UP" ? "violet" : "amber",
        icon: "home",
        selected: order.status === "PICKED_UP",
        label: `${shortId(order.id)} · drop-off`,
        sublabel: order.status === "PICKED_UP" ? "On the way" : "After pickup",
      });
    }
    if (order.status === "READY" && typeof rLat === "number" && typeof rLng === "number") {
      riderRoutes.push({ id: `to-kitchen-${order.id}`, from: pos, to: { lat: rLat, lng: rLng }, color: "var(--tone-amber)", dashed: true, active: autoRide, width: 2.6, bow: 0.1 });
    }
    if (order.status === "PICKED_UP" && drop) {
      riderRoutes.push({ id: `to-drop-${order.id}`, from: pos, to: drop, color: "var(--tomato)", active: autoRide, width: 3.2, bow: 0.12 });
    }
  }

  return (
    <div class="surface rider-surface">
      <SurfaceHeader tag="Rider app" view="rider" />
      <div class="surface-body rider-body">
        <header class="rider-hero">
          <div class="rider-hero-left">
            <p class="eyebrow">
              Rider console · {preset.label}
            </p>
            <h1 class="display">
              {greeting()}, <em>{displayName}.</em>
            </h1>
            <p class="lede">
              {online
                ? activeOrders.length > 0
                  ? "You're on a delivery — follow the buttons below or flip on auto-ride and watch it finish."
                  : "You're online and listening for dispatch offers. Drop a test order to see the offer flow in action."
                : "You're offline. Go back online to receive offers and resume heartbeats."}
            </p>
          </div>
          <div class={cx("rider-id-card card", online ? "is-online" : "is-offline")}>
            <div class="rider-id-main">
              <Avatar name={displayName} size={46} tone="ink" />
              <div class="rider-id-text">
                <strong>{displayName}</strong>
                <small class="mono">{shortId(riderId)} · capacity {capacity}</small>
              </div>
              <span class={cx("rider-state-pill", online ? "is-online" : "is-offline")}>
                <LiveDot tone={online ? "basil" : "gray"} pulse={online} />
                {online ? "Online" : "Offline"}
              </span>
            </div>
            <div class="rider-load-row">
              <span class="eyebrow">Load</span>
              <span class="capacity-pips-lg" aria-label={`${loadUsed} of ${capacity} slots in use`}>
                {Array.from({ length: Math.max(capacity, loadUsed) }).map((_, index) => (
                  <i key={index} class={cx(index < activeOrders.length && "is-active", index >= activeOrders.length && index < loadUsed && "is-pending")} />
                ))}
              </span>
              <span class="rider-load-text mono">
                {loadUsed}/{capacity} slots
              </span>
            </div>
            <button type="button" class={cx("online-switch", online && "is-on")} role="switch" aria-checked={online} onClick={toggleOnline}>
              <span class="online-switch-track">
                <i />
              </span>
              <span class="online-switch-text">
                <strong>{online ? "Online — receiving offers" : "Offline"}</strong>
                <small>{online ? "Location pings every 8s · offers refresh every 1.2s" : "No pings · dispatch stops within 60s"}</small>
              </span>
            </button>
          </div>
        </header>

        <div class="rider-grid">
          <div class="rider-main-col">
            <section class="rider-section">
              <div class="rider-section-head">
                <div>
                  <h2 class="card-title">Incoming offers</h2>
                  <p class="card-sub">30-second response windows · first to accept wins</p>
                </div>
                <span class={cx("rider-section-meta", offerGroups.length > 0 && "is-hot")}>
                  {online ? (offerGroups.length > 0 ? `${plural(offerGroups.length, "offer")} pending` : "Listening…") : "Offline"}
                </span>
              </div>

              {offerGroups.length > 0 ? (
                <div class="offer-list">
                  {offerGroups.map((group) => (
                    <OfferCard
                      key={group.key}
                      group={group}
                      now={now}
                      riderPos={pos}
                      capacity={capacity}
                      activeCount={activeOrders.length}
                      busy={offerBusy === group.key}
                      disabled={offerBusy !== null}
                      onAccept={() => void acceptGroup(group)}
                      onDecline={() => void declineGroup(group)}
                    />
                  ))}
                </div>
              ) : (
                <div class="card rider-empty">
                  <span class={cx("radar-art", online && "is-listening")} aria-hidden="true">
                    <i class="radar-ring radar-ring-1" />
                    <i class="radar-ring radar-ring-2" />
                    <i class="radar-ring radar-ring-3" />
                    <span class="radar-core">
                      <Icon name="bike" size={22} />
                    </span>
                  </span>
                  <div class="rider-empty-text">
                    <strong>{online ? "No offers right now" : "You're offline"}</strong>
                    <p>
                      {online
                        ? "As soon as a nearby order turns READY, dispatch sends it here with a 30-second countdown."
                        : "Flip the switch above to go back online. Any offers you had will expire on their own."}
                    </p>
                    <div class="rider-empty-actions">
                      <button
                        type="button"
                        class="btn btn-primary btn-sm"
                        disabled={!online || spawning}
                        onClick={() => void dropTestOrder().then((ok) => ok && toast({ title: "Order ready", text: "A paid, READY order was dropped beside you — dispatch is offering it now.", tone: "info" }))}
                      >
                        {spawning ? <Spinner size={14} /> : <Icon name="plus" size={15} />}
                        {spawning ? "Dropping order…" : "Drop a test order"}
                      </button>
                      {!autoAccept && online && (
                        <button type="button" class="btn btn-ghost btn-sm" onClick={() => setAutoAccept(true)}>
                          <Icon name="zap" size={14} />
                          Auto-accept offers
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </section>

            <section class="rider-section">
              <div class="rider-section-head">
                <div>
                  <h2 class="card-title">Active deliveries</h2>
                  <p class="card-sub">Pickup and drop-off steps update the customer's live view</p>
                </div>
                <span class="rider-section-meta">
                  {activeOrders.length}/{capacity} slots in use
                </span>
              </div>

              {activeOrders.length > 0 ? (
                <div class="active-list">
                  {activeOrders.map((order) => (
                    <ActiveOrderCard
                      key={order.id}
                      order={order}
                      pos={pos}
                      now={now}
                      autoRide={autoRide}
                      busy={busyOrder === `PICKED_UP:${order.id}` || busyOrder === `DELIVERED:${order.id}`}
                      onAdvance={(status) => void advanceOrder(order, status)}
                    />
                  ))}
                </div>
              ) : (
                <div class="card rider-empty rider-empty-inline">
                  <span class="rider-empty-icon">
                    <Icon name="package" size={20} />
                  </span>
                  <div class="rider-empty-text">
                    <strong>No active deliveries</strong>
                    <p>Accept an offer and it will appear here with a pickup step, then a drop-off step.</p>
                  </div>
                </div>
              )}
            </section>

            {deliveredOrders.length > 0 && (
              <section class="rider-section">
                <div class="rider-section-head">
                  <div>
                    <h2 class="card-title">Recently completed</h2>
                    <p class="card-sub">Delivered orders for this rider</p>
                  </div>
                  <span class="rider-section-meta">{plural(deliveredOrders.length, "delivery", "deliveries")}</span>
                </div>
                <div class="card completed-list">
                  {deliveredOrders.slice(0, 5).map((order) => (
                    <div key={order.id} class="completed-row">
                      <span class="completed-check">
                        <Icon name="check" size={13} strokeWidth={2.4} />
                      </span>
                      <div class="completed-text">
                        <strong class="mono">{shortId(order.id)}</strong>
                        <small>
                          {order.restaurant?.name || "Kitchen"}
                          {order.delivered_at ? ` · ${formatClock(order.delivered_at)}` : ""}
                          {order.batch_size && order.batch_size > 1 ? ` · batch stop ${order.route_sequence}/${order.batch_size}` : ""}
                        </small>
                      </div>
                      <span class="completed-payout mono">{money(order.rider_payout ?? 0, order.currency)}</span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>

          <aside class="rider-rail">
            <section class="card rider-map-card">
              <header class="track-card-head">
                <div>
                  <h2 class="card-title">Your map</h2>
                  <p class="card-sub">{autoRide ? "Following you as auto-ride moves" : "You, kitchens and drop-offs"}</p>
                </div>
                <span class="stream-pill stream-pill-basil">
                  <LiveDot tone={online ? "basil" : "gray"} pulse={online} />
                  {online ? "GPS on" : "Paused"}
                </span>
              </header>
              <MapView
                cityId={city}
                markers={riderMarkers}
                routes={riderRoutes}
                height={252}
                focus={autoRide && online ? pos : null}
                focusZoom={autoRide && online ? 132 : null}
                autoFitKey={`${activeOrders.length > 0 ? activeOrders.map((o) => o.id).join(",") : "idle"}:${autoRide ? "follow" : "fit"}`}
                ariaLabel="Rider map"
                hud={
                  <div class="map-hud-row">
                    <span class="hud-pill">
                      <LiveDot tone={online ? "basil" : "gray"} pulse={online} />
                      {online ? "Sharing location" : "Location paused"}
                    </span>
                  </div>
                }
              />
            </section>

            <section class="card automation-card">
              <header class="automation-head">
                <div>
                  <span class="eyebrow">Auto-pilot</span>
                  <h2 class="card-title">Run the shift for me</h2>
                </div>
                <span class={cx("automation-state", (autoAccept || autoRide || autoDemand) && online && "is-on")}>
                  {(autoAccept || autoRide || autoDemand) && online ? "Active" : "Manual"}
                </span>
              </header>
              <div class="toggle-list">
                <ToggleRow
                  icon="zap"
                  label="Auto-accept offers"
                  hint="Takes the first offer after a beat"
                  checked={autoAccept}
                  onChange={setAutoAccept}
                />
                <ToggleRow
                  icon="navigation"
                  label="Auto-ride"
                  hint="Moves, pings location, picks up & delivers"
                  checked={autoRide}
                  onChange={setAutoRide}
                />
                <ToggleRow
                  icon="shopping-bag"
                  label="Auto-demand"
                  hint="Drops a test order nearby every 7s"
                  checked={autoDemand}
                  onChange={setAutoDemand}
                />
              </div>
              <div class="automation-actions">
                <button
                  type="button"
                  class="btn btn-surface btn-sm"
                  disabled={!online || spawning}
                  onClick={() => void dropTestOrder().then((ok) => ok && toast({ title: "Test order dropped", text: "Dispatch is sending it to you now.", tone: "info" }))}
                >
                  {spawning ? <Spinner size={14} /> : <Icon name="plus" size={14} />}
                  Drop a test order now
                </button>
                <span class="automation-count mono">
                  {sentCount} sent{autoDemand && online ? " · auto" : ""}
                </span>
              </div>
              {activity.length > 0 ? (
                <ul class="activity-log">
                  {activity.slice(0, 5).map((row, index) => (
                    <li key={`${row.t}-${index}`} class={`act-${row.tone}`}>
                      <time class="mono">{formatClock(row.t)}</time>
                      <span>{row.text}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p class="automation-hint">Flip all three on, drop one test order, then sit back: the rider accepts, rides, picks up and delivers.</p>
              )}
            </section>

            <section class="card shift-card">
              <header class="shift-head">
                <span class="eyebrow">This session</span>
                <span class="shift-online mono">
                  <Icon name="clock" size={12} />
                  {online ? formatShiftTime(onlineFor) : "offline"}
                </span>
              </header>
              <div class="shift-stats">
                <div>
                  <span>Earned</span>
                  <strong class="mono">{money(sessionEarned, "USD")}</strong>
                </div>
                <div>
                  <span>Delivered</span>
                  <strong class="mono">{sessionCount}</strong>
                </div>
                <div>
                  <span>Orders sent</span>
                  <strong class="mono">{sentCount}</strong>
                </div>
              </div>
              <div class="shift-meter">
                <div class="shift-meter-row">
                  <span>Capacity used</span>
                  <span class="mono">
                    {loadUsed}/{capacity}
                  </span>
                </div>
                <div class="shift-meter-track">
                  <i style={{ width: `${clamp((loadUsed / Math.max(1, capacity)) * 100, 0, 100)}%` }} />
                </div>
              </div>
            </section>

            <button type="button" class="link-btn rider-switch" onClick={switchRider}>
              <Icon name="refresh" size={14} />
              Switch rider or create a new one
            </button>
          </aside>
        </div>
      </div>
    </div>
  );
}

function mergeOrders(prev: Order[], incoming: Order[]): Order[] {
  const map = new Map(prev.map((order) => [order.id, order]));
  for (const order of incoming) map.set(order.id, order);
  return Array.from(map.values()).sort((a, b) => Date.parse(b.created_at ?? "") - Date.parse(a.created_at ?? ""));
}

function formatShiftTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

// ---------- Toggle row ----------

function ToggleRow({
  icon,
  label,
  hint,
  checked,
  onChange,
}: {
  icon: IconName;
  label: string;
  hint: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <button type="button" class={cx("toggle-row", checked && "is-on")} role="switch" aria-checked={checked} onClick={() => onChange(!checked)}>
      <span class="toggle-row-icon">
        <Icon name={icon} size={15} />
      </span>
      <span class="toggle-row-text">
        <strong>{label}</strong>
        <small>{hint}</small>
      </span>
      <span class="toggle-row-switch">
        <i />
      </span>
    </button>
  );
}

// ---------- Offer card ----------

function OfferCard({
  group,
  now,
  riderPos,
  capacity,
  activeCount,
  busy,
  disabled,
  onAccept,
  onDecline,
}: {
  group: OfferGroup;
  now: number;
  riderPos: LatLng;
  capacity: number;
  activeCount: number;
  busy: boolean;
  disabled: boolean;
  onAccept: () => void;
  onDecline: () => void;
}) {
  const primary = group.primary;
  const isBatch = Boolean(group.batchId && group.offers.length > 1);
  const expiresMs = primary.expires_at ? Date.parse(primary.expires_at) : now + (primary.expires_in_seconds ?? 30) * 1000;
  const createdMs = primary.created_at ? Date.parse(primary.created_at) : expiresMs - 30000;
  const remaining = Math.max(0, Math.ceil((expiresMs - now) / 1000));
  const totalWindow = Math.max(1, Math.round((expiresMs - createdMs) / 1000));
  const payout = group.offers.reduce((sum, offer) => sum + (offer.rider_payout ?? 0), 0);
  const orderTotal = group.offers.reduce((sum, offer) => sum + (offer.total ?? 0), 0);
  const surgeBonus = group.offers.reduce((sum, offer) => sum + (offer.surge_bonus ?? 0), 0);
  const multiplier = primary.surge_multiplier ?? 1;
  const needed = group.offers.length;
  const fits = isBatch ? activeCount + needed <= capacity : activeCount < capacity;
  const expiring = remaining <= 8;

  return (
    <article class={cx("offer-card", isBatch && "is-batch", multiplier > 1.01 && "is-surge", expiring && "is-expiring")}>
      <div class="offer-ribbon">
        {isBatch ? (
          <span class="offer-ribbon-chip offer-ribbon-batch">
            <Icon name="batch" size={13} />
            Batched route · {needed} stops, one pickup
          </span>
        ) : (
          <span class="offer-ribbon-chip">
            <Icon name="package" size={13} />
            New delivery offer
          </span>
        )}
        {multiplier > 1.01 && <SurgeBadge multiplier={multiplier} level={primary.surge_level} size="sm" />}
      </div>

      <div class="offer-main">
        <div class="offer-info">
          <span class="offer-payout-label">You'll earn{isBatch ? " for both stops" : ""}</span>
          <div class="offer-payout-row">
            <strong class="offer-payout mono">{money(payout, "USD")}</strong>
            {surgeBonus > 0.004 && <span class="offer-bonus">incl. {money(surgeBonus, "USD")} surge</span>}
          </div>
          <div class="offer-meta-row">
            <span>
              <Icon name="receipt" size={13} />
              Order value {money(orderTotal, "USD")}
            </span>
            <span>
              <Icon name="map-pin" size={13} />
              Pickup {formatKm(primary.distance_km ?? 0)} away
            </span>
          </div>

          <ul class="offer-stops">
            {group.offers.map((offer) => (
              <li key={offer.offer_id}>
                <span class="offer-stop-seq">{isBatch ? offer.route_sequence ?? "•" : "•"}</span>
                <span class="offer-stop-text">
                  <strong class="mono">{shortId(offer.order_id)}</strong>
                  <small>
                    {isBatch ? `Stop ${offer.route_sequence ?? "?"} · ` : ""}
                    {offer.delivery ? `drop-off ${formatKm(haversineKm(riderPos, offer.delivery))} from you` : "Customer drop-off"}
                  </small>
                </span>
                <span class="offer-stop-pay mono">{money(offer.rider_payout ?? 0, "USD")}</span>
              </li>
            ))}
          </ul>
        </div>

        <div class="offer-timer">
          <CountdownRing totalSeconds={totalWindow} remainingSeconds={remaining} size={78} stroke={5.5} />
          <span class="offer-timer-label">{remaining <= 0 ? "Expired" : "to respond"}</span>
        </div>
      </div>

      {!fits && (
        <p class="offer-warning">
          <Icon name="alert" size={14} />
          You need {needed} free slot{needed === 1 ? "" : "s"} for this offer — finish a delivery first.
        </p>
      )}

      <div class="offer-actions">
        <button type="button" class="btn btn-surface offer-decline" disabled={disabled} onClick={onDecline}>
          Decline
        </button>
        <button type="button" class="btn btn-primary offer-accept" disabled={disabled || !fits} onClick={onAccept}>
          {busy ? <Spinner size={16} /> : <Icon name="check" size={17} strokeWidth={2.2} />}
          {busy ? "Accepting…" : isBatch ? `Accept batch · ${money(payout, "USD")}` : `Accept delivery · ${money(payout, "USD")}`}
        </button>
      </div>
    </article>
  );
}

// ---------- Active order card ----------

function ActiveOrderCard({
  order,
  pos,
  now,
  autoRide,
  busy,
  onAdvance,
}: {
  order: Order;
  pos: LatLng;
  now: number;
  autoRide: boolean;
  busy: boolean;
  onAdvance: (status: "PICKED_UP" | "DELIVERED") => void;
}) {
  const pickedUp = order.status === "PICKED_UP";
  const currency = order.currency || "USD";
  const restaurantPoint: LatLng | null =
    typeof order.restaurant?.lat === "number" && typeof order.restaurant?.lng === "number"
      ? { lat: order.restaurant.lat, lng: order.restaurant.lng }
      : null;
  const dropoff = order.delivery ?? null;
  const target = pickedUp ? dropoff : restaurantPoint;
  const distance = target ? haversineKm(pos, target) : null;
  const eta = remainingEta(order, now);
  const isBatch = Boolean(order.batch_size && order.batch_size > 1);

  return (
    <article class={cx("active-card card", pickedUp && "is-picked")}>
      <div class="active-head">
        <div class="active-title">
          <StatusBadge status={order.status} size="sm" />
          <strong class="mono">{shortId(order.id)}</strong>
          {isBatch && (
            <span class="badge badge-violet badge-sm">
              <Icon name="batch" size={11} />
              Stop {order.route_sequence}/{order.batch_size}
            </span>
          )}
        </div>
        <span class="active-payout mono">{money(order.rider_payout ?? 0, currency)}</span>
      </div>

      <div class="active-steps">
        <div class={cx("active-step", !pickedUp && "is-current", pickedUp && "is-done")}>
          <span class="active-step-node">
            <Icon name={pickedUp ? "check" : "store"} size={14} />
          </span>
          <div class="active-step-text">
            <span class="eyebrow">Step 1 · Pickup</span>
            <strong>{order.restaurant?.name || "Kitchen"}</strong>
            <small>{pickedUp ? `Picked up${order.picked_up_at ? ` at ${formatClock(order.picked_up_at)}` : ""}` : distance !== null ? `${formatKm(distance)} to the kitchen` : "Head to the kitchen"}</small>
          </div>
        </div>
        <i class={cx("active-step-link", pickedUp && "is-done")} />
        <div class={cx("active-step", pickedUp && "is-current")}>
          <span class="active-step-node">
            <Icon name="home" size={14} />
          </span>
          <div class="active-step-text">
            <span class="eyebrow">Step 2 · Drop-off</span>
            <strong>Customer drop-off</strong>
            <small>
              {pickedUp
                ? `${distance !== null ? `${formatKm(distance)} away` : "On the way"}${eta !== null ? ` · ETA ${etaText(eta)}` : ""}`
                : "After pickup"}
            </small>
          </div>
        </div>
      </div>

      <div class="active-actions">
        {pickedUp ? (
          <button type="button" class="btn btn-primary btn-lg active-cta" disabled={busy} onClick={() => onAdvance("DELIVERED")}>
            {busy ? <Spinner size={17} /> : <Icon name="check-circle" size={18} />}
            {busy ? "Completing…" : `Mark delivered · ${money(order.rider_payout ?? 0, currency)}`}
          </button>
        ) : (
          <button type="button" class="btn btn-primary btn-lg active-cta" disabled={busy} onClick={() => onAdvance("PICKED_UP")}>
            {busy ? <Spinner size={17} /> : <Icon name="package" size={18} />}
            {busy ? "Updating…" : "Mark picked up"}
          </button>
        )}
        {autoRide ? (
          <span class="active-auto">
            <LiveDot tone="basil" /> Auto-riding to {pickedUp ? "the customer" : "the kitchen"}…
          </span>
        ) : (
          <span class="active-hint">Or turn on auto-ride to move and update for you</span>
        )}
      </div>
    </article>
  );
}
