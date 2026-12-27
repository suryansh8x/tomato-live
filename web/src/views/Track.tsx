import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ApiError, fetchOrder, streamOrder, type Cancelable, type StreamState } from "../api";
import { Icon, Logo } from "../components/Icon";
import { MapView, type MapMarker, type MapRoute } from "../components/MapView";
import { SurfaceHeader } from "../components/SurfaceHeader";
import { SupportChat } from "../components/SupportChat";
import { buildTimeline } from "../components/timeline";
import {
  Avatar,
  Lifecycle,
  LiveDot,
  PaymentBadge,
  Spinner,
  StatusBadge,
  SurgeBadge,
  statusLabel,
} from "../components/ui";
import { cityPreset } from "../cities";
import { runScenario } from "../demo";
import { useNow } from "../hooks";
import { ensureAdmin, getState, navigate, setSession, toast, toastError, useApp } from "../store";
import type { LatLng, Order } from "../types";
import {
  copyText,
  cx,
  destination,
  etaHeadline,
  etaText,
  formatClock,
  formatClockSeconds,
  formatKm,
  humanStatus,
  money,
  plural,
  remainingEta,
  routePoint,
  shortId,
} from "../utils";

interface LoadFailure {
  status: number;
  message: string;
}

interface FeedRow {
  type: string;
  time: number;
  message?: string;
  status?: string;
  previous?: string;
}

export function TrackView() {
  const app = useApp();
  const { city, session, adminToken, adminStatus, loggedOut } = app;
  const preset = useMemo(() => cityPreset(city), [city]);
  const orderId = session.trackOrderId ?? null;
  const customerToken = session.trackToken ?? null;
  const shareable = Boolean(customerToken);
  const token = customerToken || adminToken || null;
  const resolvingToken = Boolean(orderId && !token && !loggedOut && adminStatus !== "error");
  const noAccess = Boolean(orderId && !token && !resolvingToken);

  useEffect(() => {
    if (orderId && !token && !loggedOut && adminStatus !== "error" && adminStatus !== "loading") {
      void ensureAdmin();
    }
  }, [orderId, token, loggedOut, adminStatus]);

  if (!orderId || noAccess) {
    return <TrackLanding notice={noAccess ? "That order needs an access token to open. Paste the token from your link below, or start a live demo order." : null} />;
  }

  if (resolvingToken || (!token && adminStatus === "loading")) {
    return (
      <div class="surface">
        <SurfaceHeader tag="Customer tracking" view="track" />
        <div class="surface-body track-loading">
          <div class="card loading-card">
            <Spinner size={22} />
            <strong>Opening live tracking…</strong>
            <p>Restoring your console session for this order.</p>
          </div>
        </div>
      </div>
    );
  }

  if (!token) {
    return <TrackLanding notice="Sign in on the dispatch console or paste the access token from your tracking link." />;
  }

  // Remount the tracking session whenever order / shard / credential changes.
  return <TrackSession key={`${city}:${orderId}:${token}`} city={city} orderId={orderId} token={token} shareable={shareable} />;
}

// ---------- Landing / lookup ----------

function TrackLanding({ notice }: { notice?: string | null }) {
  const app = useApp();
  const { city, adminToken } = app;
  const preset = useMemo(() => cityPreset(city), [city]);
  const [orderInput, setOrderInput] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const run = app.demoRun;
  const runActive = run?.status === "running";
  const demoStarting = Boolean(runActive && run?.city === city && run.kind === "journey");

  const preview = useMemo(() => buildPreview(preset.center, preset.bearing), [preset]);

  async function submitLookup(event: Event): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const id = orderInput.trim();
    if (!id) {
      setFormError("Enter an order ID — it looks like ord_…");
      return;
    }
    const explicitToken = tokenInput.trim();
    let useToken = explicitToken || adminToken || "";
    setBusy(true);
    setFormError(null);
    try {
      if (!useToken) {
        // Allow console sessions to look up orders; failure falls back to the token hint below.
        useToken = (await ensureAdmin()) || "";
        if (!useToken) throw new ApiError(401, "UNAUTHORIZED", "This order needs an access token from its tracking link.");
      }
      const found = await fetchOrder(city, useToken, id);
      setSession({
        trackOrderId: found.id,
        trackToken: explicitToken || undefined,
        trackSource: explicitToken ? "lookup" : "console",
      });
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401 || err.status === 403) setFormError("That token can't open this order. Check the token from your tracking link.");
        else if (err.status === 404) setFormError(`No order “${id}” exists in shard “${city}”.`);
        else if (err.status === 429) setFormError(`Too many attempts — try again in ${err.retryAfter ?? 30}s.`);
        else setFormError(err.message);
      } else {
        setFormError(err instanceof Error ? err.message : "Could not reach the tracking service.");
      }
    } finally {
      setBusy(false);
    }
  }

  function startDemo(): void {
    const current = getState().demoRun;
    if (current?.status === "running") {
      if (current.city === city && current.result?.orderId && current.result.trackToken) {
        setSession({ trackOrderId: current.result.orderId, trackToken: current.result.trackToken, trackSource: "demo-journey" });
        return;
      }
      toast({
        title: "Scenario already running",
        text: `“${current.title}” is still running${current.city !== city ? ` on shard ${current.city}` : ""}. Cancel it or wait for it to finish.`,
        tone: "warn",
      });
      return;
    }
    void runScenario("journey", {
      onOrder(info) {
        if (!info.customerToken) return;
        setSession({ trackOrderId: info.orderId, trackToken: info.customerToken, trackSource: "demo-journey" });
      },
    });
  }

  return (
    <div class="surface track-landing">
      <SurfaceHeader tag="Customer tracking" view="track" />
      <div class="track-landing-body">
        <section class="track-hero">
          <div class="track-hero-copy">
            <span class="eyebrow eyebrow-tomato">
              <LiveDot tone="tomato" /> Live order tracking
            </span>
            <h1 class="display display-xl">
              Follow dinner,
              <br />
              <em>turn by turn.</em>
            </h1>
            <p class="lede lede-lg">
              Watch your order leave the kitchen, meet its rider and find its way to your door — with an ETA that refreshes on every
              ping and answers grounded in what is actually happening.
            </p>

            {notice && (
              <div class="track-notice" role="status">
                <Icon name="info" size={16} />
                <span>{notice}</span>
              </div>
            )}

            <form class="lookup-card card" onSubmit={(event) => void submitLookup(event)}>
              <div class="lookup-head">
                <h2>Track an order</h2>
                <span class="lookup-shard mono">shard · {city}</span>
              </div>
              <label class="field">
                <span class="eyebrow">Order ID</span>
                <div class="input-icon">
                  <Icon name="receipt" size={16} />
                  <input
                    class="input mono"
                    placeholder="ord_…"
                    value={orderInput}
                    autoComplete="off"
                    spellcheck={false}
                    onInput={(event) => setOrderInput((event.currentTarget as HTMLInputElement).value)}
                  />
                </div>
              </label>
              <label class="field">
                <span class="eyebrow">
                  Access token <i class="optional">optional for console sessions</i>
                </span>
                <div class="input-icon">
                  <Icon name="shield" size={16} />
                  <input
                    class="input mono"
                    placeholder="Paste the token from your tracking link"
                    value={tokenInput}
                    autoComplete="off"
                    spellcheck={false}
                    onInput={(event) => setTokenInput((event.currentTarget as HTMLInputElement).value)}
                  />
                </div>
              </label>
              {formError && (
                <div class="form-error" role="alert">
                  <Icon name="alert-circle" size={15} />
                  <span>{formError}</span>
                </div>
              )}
              <button type="submit" class="btn btn-primary btn-lg lookup-submit" disabled={busy}>
                {busy ? <Spinner size={17} /> : <Icon name="navigation" size={17} />}
                {busy ? "Finding your order…" : "Track order"}
              </button>

              <div class="lookup-divider">
                <span>new here?</span>
              </div>

              <button type="button" class="btn btn-surface btn-lg lookup-demo" disabled={demoStarting} onClick={() => startDemo()}>
                {demoStarting ? <Spinner size={17} /> : <Icon name="play" size={16} />}
                {demoStarting ? "Starting your demo order…" : "Start a live demo order"}
              </button>
              <p class="lookup-foot">
                <Icon name="sparkles" size={13} />
                Places, pays and delivers a real order through the API — about 10 seconds, all live.
              </p>
            </form>
          </div>

          <div class="track-hero-visual">
            <div class="preview-frame">
              <MapView
                cityId={city}
                markers={preview.markers}
                routes={preview.routes}
                height="clamp(360px, 40vw, 540px)"
                interactive={false}
                controls={false}
                autoFitKey="preview"
                className="preview-map"
                ariaLabel="Example of live order tracking"
                overlay={
                  <div class="preview-overlay">
                    <span class="pv-chip">
                      <LiveDot tone="basil" /> Live · Rider picked up
                    </span>
                    <span class="pv-eta">
                      <small>Arriving in</small>
                      <strong class="mono">
                        14<i>min</i>
                      </strong>
                      <em class="pv-bar">
                        <i style={{ width: "72%" }} />
                      </em>
                      <span>1.2 km away · ETA 8:42 PM</span>
                    </span>
                    <span class="pv-rider">
                      <Avatar name="Rider 1" size={36} tone="ink" />
                      <span class="pv-rider-text">
                        <strong>Rider 1</strong>
                        <small>On the way · 60s heartbeat</small>
                      </span>
                      <span class="pv-rider-icon">
                        <Icon name="bike" size={16} />
                      </span>
                    </span>
                    <span class="pv-ai">
                      <span class="pv-ai-icon">
                        <Icon name="sparkles" size={14} />
                      </span>
                      <span>
                        <strong>Ask Tomato AI</strong>
                        <small>“Where is my order?”</small>
                      </span>
                    </span>
                  </div>
                }
              />
            </div>
            <span class="preview-stamp">
              <Icon name="map-pin" size={13} /> {preset.label} · synthetic map · live data in the real view
            </span>
          </div>
        </section>

        <section class="track-features" aria-label="Tracking highlights">
          <div class="feature">
            <span class="feature-icon">
              <Icon name="radio" size={18} />
            </span>
            <div>
              <strong>Streamed, not polled</strong>
              <p>Server-Sent Events push every status change, payment and rider ping the instant it happens — with auto-reconnect built in.</p>
            </div>
          </div>
          <div class="feature">
            <span class="feature-icon feature-icon-amber">
              <Icon name="timer" size={18} />
            </span>
            <div>
              <strong>ETAs that keep up</strong>
              <p>Each rider ping recomputes the distance left and the arrival time, so the countdown in the hero ticks against real data.</p>
            </div>
          </div>
          <div class="feature">
            <span class="feature-icon feature-icon-violet">
              <Icon name="sparkles" size={18} />
            </span>
            <div>
              <strong>Answers you can trust</strong>
              <p>Tomato AI reads the order, rider heartbeat, offer history and delay classifier before it answers — never invented.</p>
            </div>
          </div>
        </section>

        <footer class="track-footer">
          <span>
            <Logo compact /> <span class="track-footer-copy">Tomato Live — multi-city dispatch & tracking</span>
          </span>
          <span class="track-footer-links">
            <a href="/docs" target="_blank" rel="noreferrer">
              API docs
            </a>
            <button type="button" class="link-btn" onClick={() => navigate("rider")}>
              Rider app
            </button>
            <button type="button" class="link-btn" onClick={() => navigate("ops")}>
              Dispatch console
            </button>
          </span>
        </footer>
      </div>
    </div>
  );
}

function buildPreview(center: LatLng, bearing: number): { markers: MapMarker[]; routes: MapRoute[] } {
  const drop = destination(center, 2.0, bearing);
  const rider = routePoint(center, drop, 0.57, 0.14);
  const markers: MapMarker[] = [
    { id: "preview-kitchen", kind: "restaurant", lat: center.lat, lng: center.lng, tone: "amber", icon: "store", label: "Kitchen", sublabel: "Pickup point" },
    { id: "preview-rider", kind: "rider", lat: rider.lat, lng: rider.lng, label: "Rider 1", sublabel: "On the way", pulse: true, online: true },
    { id: "preview-drop", kind: "dropoff", lat: drop.lat, lng: drop.lng, tone: "tomato", icon: "home", label: "Drop-off", sublabel: "Your address", selected: true },
  ];
  const routes: MapRoute[] = [
    { id: "preview-route", from: center, to: drop, color: "var(--tomato)", dashed: true, bow: 0.14, width: 3 },
    { id: "preview-ride", from: rider, to: drop, color: "var(--tomato)", active: true, bow: 0.12, width: 3.4 },
  ];
  return { markers, routes };
}

// ---------- Live tracking session ----------

function TrackSession({ city, orderId, token, shareable }: { city: string; orderId: string; token: string; shareable: boolean }) {
  const preset = useMemo(() => cityPreset(city), [city]);
  const [order, setOrder] = useState<Order | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [streamState, setStreamState] = useState<StreamState>("connecting");
  const [streamError, setStreamError] = useState<string | null>(null);
  const [feed, setFeed] = useState<FeedRow[]>([]);
  const [retryTick, setRetryTick] = useState(0);
  const lastSseAtRef = useRef(0);
  const [copied, setCopied] = useState(false);
  const now = useNow(1000);

  useEffect(() => {
    let cancelled = false;
    let handle: Cancelable | null = null;
    let pollTimer = 0;
    let hasSnapshot = false;
    lastSseAtRef.current = 0;
    setOrder(null);
    setLoading(true);
    setFailure(null);
    setFeed([]);
    setStreamError(null);
    setStreamState("connecting");

    const refresh = async () => {
      try {
        const fresh = await fetchOrder(city, token, orderId);
        if (cancelled) return;
        hasSnapshot = true;
        setLoading(false);
        setFailure(null);
        if (Date.now() - lastSseAtRef.current > 1600) setOrder(fresh);
      } catch (err) {
        if (cancelled) return;
        setLoading(false);
        // Only block the page when nothing has loaded yet; otherwise keep the last snapshot visible.
        if (!hasSnapshot) {
          setFailure({
            status: err instanceof ApiError ? err.status : 0,
            message: err instanceof Error ? err.message : "Could not load this order",
          });
        }
      }
    };

    void refresh();
    pollTimer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, 5000);

    handle = streamOrder(city, token, orderId, {
      onEvent(event) {
        lastSseAtRef.current = Date.now();
        if (event.order) {
          hasSnapshot = true;
          setOrder(event.order);
          setLoading(false);
          setFailure(null);
        }
        if (event.type !== "location" && event.type !== "snapshot") {
          const row: FeedRow = {
            type: event.type,
            time: Date.now(),
            message: typeof event.message === "string" ? event.message : undefined,
            status: typeof event.status === "string" ? event.status : undefined,
            previous: typeof event.previous_status === "string" ? event.previous_status : undefined,
          };
          setFeed((prev) => [row, ...prev].slice(0, 6));
        }
      },
      onState(state, detail) {
        if (cancelled) return;
        setStreamState(state);
        if (state === "live") setStreamError(null);
        if (state === "closed" && detail) setStreamError(detail);
      },
    });

    return () => {
      cancelled = true;
      window.clearInterval(pollTimer);
      handle?.close();
    };
  }, [city, token, orderId, retryTick]);

  async function copyShareLink(): Promise<void> {
    if (!shareable) return;
    const params = new URLSearchParams({ order: orderId, token });
    if (city !== "default") params.set("city", city);
    const url = `${window.location.origin}/track?${params.toString()}`;
    const ok = await copyText(url);
    setCopied(ok);
    if (ok) {
      toast({ title: "Tracking link copied", text: "Anyone with the link can watch this order live.", tone: "success" });
      window.setTimeout(() => setCopied(false), 1800);
    } else {
      toast({ title: "Couldn't copy link", text: url, tone: "warn" });
    }
  }

  function trackAnother(): void {
    setSession({ trackOrderId: undefined, trackToken: undefined, trackSource: undefined });
  }

  if (loading && !order) {
    return (
      <div class="surface">
        <SurfaceHeader tag="Customer tracking" view="track" />
        <div class="surface-body track-loading">
          <div class="card loading-card">
            <Spinner size={22} />
            <strong>Opening live tracking…</strong>
            <p>Fetching the order snapshot and subscribing to its stream.</p>
          </div>
        </div>
      </div>
    );
  }

  if (!order) {
    const failureMessage =
      failure?.status === 403 || failure?.status === 401
        ? "This browser doesn't have access to that order. Paste the access token from the tracking link."
        : failure?.status === 404
          ? "That order was not found in this shard."
          : failure?.message || streamError || "Could not open live tracking for this order.";
    return (
      <div class="surface">
        <SurfaceHeader tag="Customer tracking" view="track" />
        <div class="surface-body track-loading">
          <div class="card loading-card loading-error" role="alert">
            <span class="loading-error-icon">
              <Icon name="alert-circle" size={24} />
            </span>
            <strong>We couldn't open this order</strong>
            <p>{failureMessage}</p>
            <div class="loading-error-actions">
              {failure?.status !== 404 && failure?.status !== 401 && failure?.status !== 403 && (
                <button type="button" class="btn btn-primary" onClick={() => setRetryTick((n) => n + 1)}>
                  <Icon name="refresh" size={15} />
                  Try again
                </button>
              )}
              <button type="button" class="btn btn-surface" onClick={trackAnother}>
                <Icon name="arrow-left" size={15} />
                Track another order
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div class="surface track-tracking">
      <SurfaceHeader tag="Customer tracking" view="track" />
      <div class="surface-body track-body">
        <div class="track-toolbar">
          <button type="button" class="crumb-btn" onClick={trackAnother}>
            <Icon name="arrow-left" size={15} />
            Track another order
          </button>
          <div class="track-toolbar-right">
            <StreamPill state={streamState} />
            <button
              type="button"
              class="btn btn-surface btn-sm"
              disabled={!shareable}
              title={shareable ? "Copy a shareable link to this tracking page" : "Started from the console — only the customer's own link is shareable"}
              onClick={() => void copyShareLink()}
            >
              <Icon name={copied ? "check" : "copy"} size={14} />
              {copied ? "Link copied" : "Copy tracking link"}
            </button>
          </div>
        </div>

        <TrackDashboard
          city={city}
          token={token}
          order={order}
          preset={preset}
          now={now}
          streamState={streamState}
          streamError={streamError}
          feed={feed}
          lastSseAt={lastSseAtRef.current}
        />
      </div>
    </div>
  );
}

function StreamPill({ state }: { state: StreamState }) {
  const tone = state === "live" ? "basil" : state === "closed" ? "tomato" : "amber";
  const label = state === "live" ? "Live · SSE" : state === "connecting" ? "Connecting…" : state === "reconnecting" ? "Reconnecting…" : "Stream closed · polling";
  return (
    <span class={cx("stream-pill", `stream-pill-${tone}`)}>
      <LiveDot tone={tone} pulse={state === "live" || state === "connecting" || state === "reconnecting"} />
      {label}
    </span>
  );
}

function copyFor(order: Order): { sans: string; em: string; sub: string } {
  const restaurant = order.restaurant?.name || "the restaurant";
  const rider = order.rider?.name || "Your rider";
  const paid = Boolean(order.paid || order.payment_status === "SUCCEEDED");
  switch (order.status) {
    case "PLACED":
      return paid
        ? { sans: "Order placed.", em: "Kitchen's up.", sub: `Payment confirmed — waiting for ${restaurant} to accept your order.` }
        : { sans: "One last step —", em: "payment.", sub: `Your order is saved. Once payment succeeds, ${restaurant} can start cooking.` };
    case "ACCEPTED":
      return { sans: "In the kitchen.", em: "Smells good.", sub: `${restaurant} accepted your order and started cooking.` };
    case "READY":
      return order.rider_id
        ? { sans: "Rider assigned.", em: "Heading to pickup.", sub: `${rider} is collecting your order from ${restaurant}.` }
        : { sans: "Hot and ready.", em: "Finding your rider.", sub: `${restaurant} packed your order — dispatch is matching the nearest rider with free capacity.` };
    case "PICKED_UP":
      return { sans: "On the way to you.", em: "Almost there.", sub: `${rider} picked up your order and is heading to your door.` };
    case "DELIVERED":
      return {
        sans: "Delivered.",
        em: "Enjoy every bite.",
        sub: `Delivered at ${formatClock(order.delivered_at)}${order.rider?.name ? ` by ${order.rider.name}` : ""}. Thanks for ordering with Tomato.`,
      };
    case "CANCELLED":
      return { sans: "Order", em: "cancelled.", sub: order.cancel_reason ? `Reason: ${order.cancel_reason}` : "This order was cancelled before it could be delivered." };
    default:
      return { sans: "Order", em: "in progress.", sub: humanStatus(order) };
  }
}

function progressFor(status: string): { pct: number; label: string } {
  switch (status) {
    case "PLACED":
      return { pct: 10, label: "Order placed" };
    case "ACCEPTED":
      return { pct: 34, label: "In the kitchen" };
    case "READY":
      return { pct: 56, label: "Ready for pickup" };
    case "PICKED_UP":
      return { pct: 82, label: "On the way to you" };
    case "DELIVERED":
      return { pct: 100, label: "Delivered" };
    case "CANCELLED":
      return { pct: 0, label: "Cancelled" };
    default:
      return { pct: 0, label: status };
  }
}

function TrackDashboard({
  city,
  token,
  order,
  preset,
  now,
  streamState,
  streamError,
  feed,
  lastSseAt,
}: {
  city: string;
  token: string;
  order: Order;
  preset: ReturnType<typeof cityPreset>;
  now: number;
  streamState: StreamState;
  streamError: string | null;
  feed: FeedRow[];
  lastSseAt: number;
}) {
  const copy = copyFor(order);
  const currency = order.currency || "USD";
  const paid = Boolean(order.paid || order.payment_status === "SUCCEEDED");
  const delivered = order.status === "DELIVERED";
  const cancelled = order.status === "CANCELLED";
  const etaSeconds = remainingEta(order, now);
  const eta = etaHeadline(etaSeconds);
  const progress = progressFor(order.status);
  const timeline = useMemo(() => buildTimeline(order), [order]);
  const riderName = order.rider?.name || "Your rider";

  const restaurantPoint: LatLng | null =
    typeof order.restaurant?.lat === "number" && typeof order.restaurant?.lng === "number"
      ? { lat: order.restaurant.lat, lng: order.restaurant.lng }
      : null;
  const dropoff: LatLng | null = order.delivery ?? null;
  const riderLat = order.rider_location?.lat ?? order.rider_lat ?? null;
  const riderLng = order.rider_location?.lng ?? order.rider_lng ?? null;
  const riderPoint: LatLng | null = typeof riderLat === "number" && typeof riderLng === "number" ? { lat: riderLat, lng: riderLng } : null;
  const hasRider = Boolean(order.rider_id);

  const markers: MapMarker[] = [];
  if (restaurantPoint) {
    markers.push({
      id: "kitchen",
      kind: "restaurant",
      lat: restaurantPoint.lat,
      lng: restaurantPoint.lng,
      tone: "amber",
      icon: "store",
      label: order.restaurant?.name || "Kitchen",
      sublabel: "Pickup point",
    });
  }
  if (dropoff) {
    markers.push({
      id: "drop",
      kind: "dropoff",
      lat: dropoff.lat,
      lng: dropoff.lng,
      tone: delivered ? "basil" : cancelled ? "gray" : "tomato",
      icon: "home",
      label: "Drop-off",
      sublabel: delivered ? "Delivered here" : "Your address",
      selected: !delivered,
    });
  }
  if (riderPoint && hasRider) {
    markers.push({
      id: "rider",
      kind: "rider",
      lat: riderPoint.lat,
      lng: riderPoint.lng,
      label: riderName,
      sublabel: `${order.rider_location?.online === false ? "Rider offline" : "Rider · live"}${order.rider_location?.last_seen ? ` · seen ${relativeShort(order.rider_location.last_seen, now)}` : ""}`,
      online: order.rider_location?.online !== false,
      pulse: order.status === "READY" || order.status === "PICKED_UP",
    });
  }

  const routes: MapRoute[] = [];
  if (restaurantPoint && dropoff && !cancelled) {
    routes.push({
      id: "delivery",
      from: restaurantPoint,
      to: dropoff,
      color: delivered ? "var(--tone-gray)" : "var(--tomato)",
      dashed: true,
      width: 3,
      bow: 0.15,
      faded: delivered,
    });
  }
  if (riderPoint && restaurantPoint && order.status === "READY" && hasRider) {
    routes.push({ id: "to-pickup", from: riderPoint, to: restaurantPoint, color: "var(--tone-amber)", dashed: true, active: true, width: 2.8, bow: 0.12 });
  }
  if (riderPoint && dropoff && order.status === "PICKED_UP") {
    routes.push({ id: "to-dropoff", from: riderPoint, to: dropoff, color: "var(--tomato)", active: true, width: 3.4, bow: 0.13 });
  }

  let focus: LatLng = preset.center;
  if (order.status === "PICKED_UP" && riderPoint) focus = riderPoint;
  else if (restaurantPoint && dropoff) focus = { lat: (restaurantPoint.lat + dropoff.lat) / 2, lng: (restaurantPoint.lng + dropoff.lng) / 2 };
  else if (dropoff) focus = dropoff;
  else if (restaurantPoint) focus = restaurantPoint;

  const etaEyebrow = delivered ? "Delivered" : cancelled ? "Cancelled" : "Arriving in";
  let etaSub = "";
  if (delivered) etaSub = `at ${formatClock(order.delivered_at)}`;
  else if (cancelled) etaSub = "No ETA";
  else if (order.eta_at) etaSub = `ETA ${formatClock(order.eta_at)}${typeof order.distance_remaining_km === "number" && order.distance_remaining_km > 0 ? ` · ${formatKm(order.distance_remaining_km)} away` : ""}`;
  else etaSub = order.status === "PLACED" && !paid ? "starts once payment clears" : "live estimate";

  const mapSub = delivered
    ? "Delivered — here's how it travelled"
    : cancelled
      ? "Order cancelled"
      : order.status === "PICKED_UP"
        ? "Following your rider with every ping"
        : order.status === "READY" && hasRider
          ? "Your rider is heading to the kitchen"
          : "Kitchen to door · live route";

  const latestNote = feed.find((row) => row.type === "dispatch_update" && row.message);

  return (
    <>
      <section class="card track-status-card">
        <div class="track-status-main">
          <div class="track-status-badges">
            <StatusBadge status={order.status} />
            <PaymentBadge order={order} />
            {(order.surge_multiplier ?? 1) > 1.01 && <SurgeBadge multiplier={order.surge_multiplier} level={order.surge_level} size="sm" />}
            {order.batch_size && order.batch_size > 1 && (
              <span class="badge badge-violet badge-sm">
                <Icon name="batch" size={12} />
                Batched stop {order.route_sequence}/{order.batch_size}
              </span>
            )}
          </div>
          <h1 class="display track-headline">
            {copy.sans} <em>{copy.em}</em>
          </h1>
          <p class="track-subline">{copy.sub}</p>
          <Lifecycle order={order} />
        </div>
        <div class={cx("track-eta-box", delivered && "is-delivered", cancelled && "is-cancelled")}>
          <span class="eyebrow">{etaEyebrow}</span>
          <div class="track-eta-big">
            <span class="mono">{eta.value}</span>
            {eta.unit && <span class="track-eta-unit">{eta.unit}</span>}
          </div>
          <span class="track-eta-sub">{etaSub}</span>
          <div class="track-progress" aria-hidden="true">
            <i style={{ width: `${progress.pct}%` }} />
          </div>
          <span class="track-progress-label">{progress.label}</span>
        </div>
      </section>

      <div class="track-grid">
        <div class="track-main-col">
          <section class="card track-map-card">
            <header class="track-card-head">
              <div>
                <h2 class="card-title">Live location</h2>
                <p class="card-sub">{mapSub}</p>
              </div>
              <div class="track-card-head-right">
                <StreamPill state={streamState} />
              </div>
            </header>
            <div class="track-map-wrap">
              <MapView
                cityId={city}
                markers={markers}
                routes={routes}
                height={436}
                focus={focus}
                focusZoom={162}
                autoFitKey={order.id}
                ariaLabel="Live order route map"
                hud={
                  <div class="map-hud-row">
                    <span class="hud-pill">
                      <LiveDot tone={streamState === "live" ? "basil" : "amber"} pulse={streamState !== "closed"} />
                      {humanStatus(order)}
                    </span>
                    {typeof order.eta_seconds === "number" && !delivered && !cancelled && order.status !== "PLACED" && (
                      <span class="hud-text">ETA {etaText(remainingEta(order, now))}</span>
                    )}
                  </div>
                }
                overlay={
                  order.status === "PLACED" ? (
                    <div class="map-empty card-float map-empty-compact">
                      <span class="map-empty-mark">
                        <Icon name="clock" size={19} />
                      </span>
                      <strong>{paid ? "Waiting for the kitchen" : "Awaiting payment"}</strong>
                      <p>
                        {paid
                          ? "The restaurant hasn't accepted yet. Live tracking switches on the moment they do."
                          : "Once the signed payment webhook lands, the restaurant can accept your order."}
                      </p>
                    </div>
                  ) : null
                }
              />
            </div>
            <footer class="track-map-foot">
              <span>
                <Icon name="radio" size={13} />
                {streamState === "live"
                  ? `Streaming live${lastSseAt ? ` · last push ${relativeShort(lastSseAt, now)}` : ""}`
                  : streamState === "closed"
                    ? "Stream unavailable — polling every 5s"
                    : "Connecting to live stream…"}
              </span>
              {streamError && streamState !== "live" && <span class="track-map-err">{streamError}</span>}
            </footer>
          </section>

          <section class="card track-items-card">
            <header class="track-card-head">
              <div>
                <h2 class="card-title">{order.restaurant?.name || "Your order"}</h2>
                <p class="card-sub">
                  {plural((order.items ?? []).length, "line item")} · Order {shortId(order.id, 8)}
                </p>
              </div>
              <span class={cx("paid-stamp", paid ? "is-paid" : "is-unpaid")}>
                <Icon name={paid ? "check" : "clock"} size={13} />
                {paid ? `Paid ${money(order.paid_amount ?? order.total, currency)}` : "Payment pending"}
              </span>
            </header>
            <ul class="item-list track-item-list">
              {(order.items ?? []).map((item, index) => (
                <li key={index}>
                  <span class="item-qty mono">{item.qty ?? 1}×</span>
                  <span class="item-name">{item.name || `Item ${index + 1}`}</span>
                  {typeof item.price === "number" && <span class="item-price mono">{money((item.price ?? 0) * (item.qty ?? 1), currency)}</span>}
                </li>
              ))}
              {(order.items ?? []).length === 0 && <li class="item-empty">No line items on this order</li>}
            </ul>
            <div class="totals">
              <div class="total-row">
                <span>Order total</span>
                <span class="mono">{money(order.total, currency)}</span>
              </div>
              {(order.surge_fee ?? 0) > 0 && (
                <div class="total-row total-row-accent">
                  <span>Surge fee ({order.surge_multiplier}× {order.surge_level})</span>
                  <span class="mono">+{money(order.surge_fee, currency)}</span>
                </div>
              )}
              {(order.surge_fee ?? 0) > 0 && (
                <div class="total-row total-row-strong">
                  <span>Total with surge</span>
                  <span class="mono">{money(order.total_with_surge, currency)}</span>
                </div>
              )}
            </div>
            <p class="fine-print">
              {order.promised_at ? `Promised by ${formatClock(order.promised_at)} · ` : ""}
              {paid && order.payment_id ? `Payment ${shortId(order.payment_id, 10)} · ` : ""}
              Order total never changes after placement; surge is tracked separately.
            </p>
          </section>
        </div>

        <aside class="track-rail-col">
          <section class="card rider-card">
            {hasRider ? (
              <>
                <div class="rider-card-main">
                  <Avatar name={riderName} size={46} tone="ink" />
                  <div class="rider-card-text">
                    <span class="eyebrow">{delivered ? "Delivered by" : "Your rider"}</span>
                    <strong>{riderName}</strong>
                    <small>
                      {order.rider?.online === false ? "Signal lost — last known location" : "Online"}
                      {order.rider_location?.last_seen ? ` · pinged ${relativeShort(order.rider_location.last_seen, now)}` : ""}
                    </small>
                  </div>
                  <span class={cx("rider-signal", order.rider?.online === false ? "is-offline" : "is-online")}>
                    <Icon name={order.rider?.online === false ? "wifi-off" : "bike"} size={16} />
                  </span>
                </div>
                <div class="rider-card-stats">
                  <div>
                    <span>Rider ID</span>
                    <strong class="mono">{shortId(order.rider_id)}</strong>
                  </div>
                  <div>
                    <span>{order.status === "PICKED_UP" ? "Distance left" : "Order ETA"}</span>
                    <strong class="mono">
                      {order.status === "PICKED_UP"
                        ? formatKm(order.distance_remaining_km)
                        : order.status === "PLACED"
                          ? "—"
                          : etaText(etaSeconds)}
                    </strong>
                  </div>
                  <div>
                    <span>{order.batch_size && order.batch_size > 1 ? "Batch" : "Capacity"}</span>
                    <strong class="mono">
                      {order.batch_size && order.batch_size > 1
                        ? `${order.route_sequence}/${order.batch_size} stops`
                        : `${order.rider?.capacity ?? 1} order${(order.rider?.capacity ?? 1) === 1 ? "" : "s"}`}
                    </strong>
                  </div>
                </div>
              </>
            ) : (
              <div class="rider-card-empty">
                <span class="rider-card-radar">
                  <Icon name="radar" size={22} />
                </span>
                <div>
                  <span class="eyebrow">Rider</span>
                  <strong>{cancelled ? "No rider was assigned" : delivered ? "Delivered" : "Matching a rider"}</strong>
                  <p>
                    {order.status === "READY"
                      ? "Dispatch is offering this order to the nearest riders with free capacity — offers expire after 30 seconds."
                      : order.status === "PLACED" || order.status === "ACCEPTED"
                        ? "As soon as the kitchen marks it READY, the dispatch queue finds the closest rider."
                        : "No rider details for this order."}
                  </p>
                </div>
              </div>
            )}
          </section>

          <section class="card activity-card">
            <header class="card-head">
              <div>
                <h2 class="card-title">Order activity</h2>
                <p class="card-sub">Timestamped straight from the order</p>
              </div>
            </header>
            {latestNote && (
              <p class="activity-note">
                <Icon name="info" size={14} />
                {latestNote.message}
              </p>
            )}
            <ol class="timeline">
              {timeline.map((entry) => (
                <li key={entry.key} class={`tl-item is-${entry.state}`}>
                  <span class="tl-dot">
                    <Icon name={entry.state === "done" ? "check" : entry.state === "error" ? "x" : "clock"} size={11} strokeWidth={2.4} />
                  </span>
                  <div class="tl-body">
                    <div class="tl-line">
                      <strong>{entry.label}</strong>
                      {entry.at && <time>{formatClock(entry.at)}</time>}
                    </div>
                    {entry.detail && <p>{entry.detail}</p>}
                  </div>
                </li>
              ))}
            </ol>
            {feed.length > 0 && (
              <div class="activity-feed">
                {feed.slice(0, 3).map((row, index) => (
                  <span key={`${row.type}-${row.time}-${index}`} class="activity-feed-row">
                    <time class="mono">{formatClockSeconds(row.time)}</time>
                    <span>{feedLabel(row)}</span>
                  </span>
                ))}
              </div>
            )}
          </section>

          <section class="card track-ai-card">
            <header class="card-head">
              <div>
                <h2 class="card-title">
                  <span class="ai-chip">
                    <Icon name="sparkles" size={13} />
                  </span>
                  Need help? Ask Tomato AI
                </h2>
                <p class="card-sub">Grounded in this order's live status, rider pings and delay signals</p>
              </div>
            </header>
            <SupportChat
              city={city}
              token={token}
              orderId={order.id}
              greeting={`Hi! I'm looking at order ${shortId(order.id)} right now. Ask me where it is, why it might be late, or for a quick status summary.`}
            />
          </section>
        </aside>
      </div>
    </>
  );
}

function feedLabel(row: FeedRow): string {
  if (row.type === "status") {
    const from = row.previous ? statusLabel(row.previous) : null;
    const to = row.status ? statusLabel(row.status) : "Updated";
    return from ? `${from} → ${to}` : `Status: ${to}`;
  }
  if (row.type === "payment_succeeded") return "Payment succeeded";
  if (row.type === "rider_assigned") return "Rider assigned";
  if (row.type === "dispatch_update") return row.message || "Dispatch update";
  return row.type.replaceAll("_", " ");
}

function relativeShort(value: string | number | null | undefined, now: number): string {
  if (value === null || value === undefined) return "—";
  const t = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(t)) return "—";
  const seconds = Math.max(0, Math.round((now - t) / 1000));
  if (seconds < 3) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ago`;
}

