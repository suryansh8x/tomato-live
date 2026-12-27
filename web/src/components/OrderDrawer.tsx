import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  ApiError,
  cancelOrder,
  fetchOrder,
  payOrderDemo,
  serverNow,
  streamOrder,
  updateOrderStatus,
  type StreamState,
} from "../api";
import { invalidateAdmin, toastError } from "../store";
import type { LatLng, Order } from "../types";
import {
  copyText,
  etaText,
  formatClock,
  formatClockSeconds,
  formatKm,
  money,
  plural,
  remainingEta,
  shortId,
} from "../utils";
import { useNow } from "../hooks";
import { Icon } from "./Icon";
import { MapView, type MapMarker, type MapRoute } from "./MapView";
import { buildTimeline, itemCount, nextAdminAction } from "./timeline";
import { SupportChat } from "./SupportChat";
import { Lifecycle, PaymentBadge, Spinner, StatusBadge, SurgeBadge, statusLabel } from "./ui";

export interface OrderDrawerProps {
  city: string;
  token: string;
  order: Order;
  onClose: () => void;
  onOrderUpdate: (order: Order) => void;
  onOpenTrack: (order: Order) => void;
}

interface StreamEventRow {
  type: string;
  time: number;
  note?: string;
}

const EVENT_LABELS: Record<string, string> = {
  snapshot: "Snapshot received",
  status: "Status changed",
  location: "Rider location ping",
  payment_succeeded: "Payment succeeded",
  rider_assigned: "Rider assigned",
  dispatch_update: "Dispatch update",
  offer_expired: "Offer expired",
};

export function OrderDrawer({ city, token, order, onClose, onOrderUpdate, onOpenTrack }: OrderDrawerProps) {
  const [live, setLive] = useState<Order>(order);
  const [events, setEvents] = useState<StreamEventRow[]>([]);
  const [streamState, setStreamState] = useState<StreamState>("connecting");
  const [streamError, setStreamError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [copied, setCopied] = useState(false);
  const updateRef = useRef(onOrderUpdate);
  updateRef.current = onOrderUpdate;
  const orderId = order.id;

  // Keep local state in sync with fresher data from the parent's polling.
  useEffect(() => {
    setLive((prev) => {
      if (order.id !== prev.id) return order;
      const prevAt = prev.updated_at ? Date.parse(prev.updated_at) : 0;
      const nextAt = order.updated_at ? Date.parse(order.updated_at) : 0;
      return nextAt >= prevAt ? order : prev;
    });
  }, [order]);

  useEffect(() => {
    setLive(order);
    setEvents([]);
    setConfirmCancel(false);
  }, [orderId]);

  // Body scroll lock + Escape to close.
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  // Live SSE stream for this order while the drawer is open.
  useEffect(() => {
    setStreamError(null);
    setStreamState("connecting");
    const handle = streamOrder(city, token, orderId, {
      onEvent(event) {
        const time = event.timestamp ? Date.parse(event.timestamp) || serverNow() : serverNow();
        if (event.type === "location") {
          setEvents((prev) => {
            const [head, ...rest] = prev;
            if (head && head.type === "location" && serverNow() - head.time < 1600) {
              return [{ ...head, time }, ...rest];
            }
            return [{ type: "location", time }, ...prev].slice(0, 12);
          });
        } else {
          setEvents((prev) => {
            const row: StreamEventRow = { type: event.type, time, note: typeof event.message === "string" ? event.message : undefined };
            return [row, ...prev.filter((e) => !(e.type === event.type && Math.abs(e.time - time) < 400))].slice(0, 12);
          });
        }
        if (event.order) {
          setLive(event.order);
          updateRef.current(event.order);
        }
      },
      onState(state, detail) {
        setStreamState(state);
        if (state === "closed" && detail) setStreamError(detail);
      },
    });
    return () => handle.close();
  }, [city, token, orderId]);

  const paid = Boolean(live.paid || live.payment_status === "SUCCEEDED");
  const action = nextAdminAction(live);
  const cancellable = ["PLACED", "ACCEPTED", "READY"].includes(live.status);
  const currency = live.currency || "USD";
  const timeline = useMemo(() => buildTimeline(live), [live]);

  const restaurantPoint: LatLng | null =
    live.restaurant?.lat !== null && live.restaurant?.lat !== undefined && live.restaurant?.lng !== null && live.restaurant?.lng !== undefined
      ? { lat: live.restaurant.lat, lng: live.restaurant.lng }
      : null;
  const dropoff: LatLng | null = live.delivery ?? null;
  const riderPoint: LatLng | null =
    live.rider_location?.lat !== undefined && live.rider_location?.lng !== undefined
      ? { lat: live.rider_location.lat, lng: live.rider_location.lng }
      : live.rider_lat !== null && live.rider_lat !== undefined && live.rider_lng !== null && live.rider_lng !== undefined
        ? { lat: live.rider_lat, lng: live.rider_lng }
        : null;
  const hasRider = Boolean(live.rider_id);
  const isDelivered = live.status === "DELIVERED";
  const isCancelled = live.status === "CANCELLED";

  const markers: MapMarker[] = [];
  if (restaurantPoint) {
    markers.push({
      id: "restaurant",
      kind: "restaurant",
      lat: restaurantPoint.lat,
      lng: restaurantPoint.lng,
      tone: "amber",
      label: live.restaurant?.name || `Restaurant ${shortId(live.restaurant_id)}`,
      sublabel: "Kitchen · pickup point",
    });
  }
  if (dropoff) {
    markers.push({
      id: "dropoff",
      kind: "dropoff",
      lat: dropoff.lat,
      lng: dropoff.lng,
      tone: isDelivered ? "basil" : isCancelled ? "gray" : "tomato",
      icon: "home",
      label: "Drop-off",
      sublabel: isDelivered ? "Delivered here" : "Customer address",
      selected: true,
    });
  }
  if (riderPoint && hasRider) {
    markers.push({
      id: "rider",
      kind: "rider",
      lat: riderPoint.lat,
      lng: riderPoint.lng,
      label: live.rider?.name || "Rider",
      sublabel: `Rider · ${live.rider_location?.online === false ? "offline" : "online"}`,
      online: live.rider_location?.online !== false,
      pulse: ["READY", "PICKED_UP"].includes(live.status),
    });
  }
  const routes: MapRoute[] = [];
  if (restaurantPoint && dropoff && !isCancelled) {
    routes.push({
      id: "delivery",
      from: restaurantPoint,
      to: dropoff,
      color: isDelivered ? "var(--tone-gray)" : "var(--tomato)",
      dashed: true,
      faded: isDelivered,
      bow: 0.16,
    });
  }
  if (riderPoint && restaurantPoint && live.status === "READY" && hasRider) {
    routes.push({
      id: "to-pickup",
      from: riderPoint,
      to: restaurantPoint,
      color: "var(--tone-amber)",
      dashed: true,
      active: true,
      width: 2.6,
      bow: 0.12,
    });
  }
  if (riderPoint && dropoff && live.status === "PICKED_UP") {
    routes.push({
      id: "to-dropoff",
      from: riderPoint,
      to: dropoff,
      color: "var(--tomato)",
      active: true,
      width: 3.2,
      bow: 0.14,
    });
  }
  const hasRoutePoints = Boolean(dropoff || (restaurantPoint && riderPoint));

  async function runAction(kind: "pay" | "status" | "cancel", status?: string): Promise<void> {
    if (busy) return;
    setBusy(kind + (status ?? ""));
    try {
      let updated: Order;
      if (kind === "pay") {
        const res = await payOrderDemo(city, live.id, live.total);
        updated = res.order ?? (await fetchOrder(city, token, live.id));
      } else if (kind === "cancel") {
        updated = await cancelOrder(city, token, live.id, "Cancelled from the dispatch console");
      } else {
        updated = await updateOrderStatus(city, token, live.id, status!);
      }
      setLive(updated);
      updateRef.current(updated);
      setConfirmCancel(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) invalidateAdmin();
      toastError(err, "Action failed");
    } finally {
      setBusy(null);
    }
  }

  async function copyId(): Promise<void> {
    const ok = await copyText(live.id);
    setCopied(ok);
    if (ok) window.setTimeout(() => setCopied(false), 1600);
  }

  const streamTone = streamState === "live" ? "basil" : streamState === "closed" ? "tomato" : "amber";
  const streamLabel =
    streamState === "live" ? "SSE live" : streamState === "closed" ? "Stream closed" : streamState === "reconnecting" ? "Reconnecting" : "Connecting";

  return (
    <div class="drawer-root">
      <div class="drawer-backdrop" onClick={onClose} />
      <div class="drawer" role="dialog" aria-modal="true" aria-label={`Order ${shortId(live.id)} details`}>
        <header class="drawer-head">
          <div class="drawer-title">
            <span class="eyebrow">Order details</span>
            <div class="drawer-id-row">
              <h2 class="mono">{shortId(live.id, 8)}</h2>
              <button type="button" class="icon-ghost" aria-label="Copy order id" title="Copy full order id" onClick={() => void copyId()}>
                <Icon name={copied ? "check" : "copy"} size={14} />
              </button>
            </div>
          </div>
          <div class="drawer-head-right">
            <StatusBadge status={live.status} />
            <button type="button" class="icon-btn" aria-label="Close order details" onClick={onClose}>
              <Icon name="x" size={18} />
            </button>
          </div>
        </header>

        <div class="drawer-scroll">
          <section class="drawer-hero">
            <div class="drawer-hero-main">
              <p class="drawer-status-line">{heroLine(live)}</p>
              <div class="drawer-badges">
                <PaymentBadge order={live} />
                {(live.surge_multiplier ?? 1) > 1.01 && <SurgeBadge multiplier={live.surge_multiplier} level={live.surge_level} size="sm" />}
                {live.batch_size && live.batch_size > 1 && (
                  <span class="badge badge-violet badge-sm">
                    <Icon name="batch" size={12} />
                    Batch stop {live.route_sequence}/{live.batch_size}
                  </span>
                )}
              </div>
            </div>
            <div class="drawer-eta">
              <span class="eyebrow">{live.status === "DELIVERED" ? "Delivered" : isCancelled ? "Cancelled" : "ETA"}</span>
              <strong class="mono">{etaHeadline(live)}</strong>
              <small>{etaSubline(live, restaurantPoint)}</small>
            </div>
          </section>

          <Lifecycle order={live} compact />

          <div class="drawer-map-wrap">
            <MapView
              cityId={city}
              markers={markers}
              routes={routes}
              height={220}
              className="drawer-map"
              controls={false}
              fitCenter={false}
              autoFitKey={`${live.id}:${live.status}:${hasRoutePoints ? "route" : "point"}:${live.rider_id ?? "none"}`}
              ariaLabel="Order route map"
            />
            <div class="drawer-map-chip map-ui">
              <span class={`live-dot live-dot-${streamTone} ${streamState === "live" ? "is-pulsing" : ""}`} />
              {streamLabel}
            </div>
            {streamError && <div class="drawer-map-error">{streamError}</div>}
          </div>

          <div class="drawer-actions">
            {action && (
              <button
                type="button"
                class="btn btn-primary"
                disabled={busy !== null}
                onClick={() => void runAction(action.kind, action.status)}
              >
                {busy === action.kind + (action.status ?? "") ? <Spinner size={15} /> : <Icon name={action.kind === "pay" ? "credit" : "arrow-right"} size={15} />}
                {action.label}
              </button>
            )}
            {live.status === "READY" && !live.rider_id && (
              <span class="pending-chip">
                <Spinner size={14} />
                Dispatching to nearby riders…
              </span>
            )}
            <button type="button" class="btn btn-ghost" onClick={() => onOpenTrack(live)}>
              <Icon name="navigation" size={15} />
              Open in Track
            </button>
            {cancellable &&
              (confirmCancel ? (
                <span class="confirm-inline">
                  <button type="button" class="btn btn-danger btn-sm" disabled={busy !== null} onClick={() => void runAction("cancel")}>
                    {busy === "cancel" ? <Spinner size={14} /> : <Icon name="x" size={14} />}
                    Confirm cancel
                  </button>
                  <button type="button" class="btn btn-ghost btn-sm" onClick={() => setConfirmCancel(false)}>
                    Keep
                  </button>
                </span>
              ) : (
                <button type="button" class="btn btn-ghost btn-sm drawer-cancel" onClick={() => setConfirmCancel(true)}>
                  <Icon name="trash" size={14} />
                  Cancel order
                </button>
              ))}
          </div>
          {cancellable && <p class="drawer-hint">Admin actions call the same state machine the apps use, so invalid transitions are rejected by the backend.</p>}

          <section class="drawer-section">
            <h3 class="section-title">Trip details</h3>
            <dl class="kv-grid">
              <div>
                <dt>Restaurant</dt>
                <dd>
                  {live.restaurant?.name || "Restaurant"}
                  <small class="mono">{shortId(live.restaurant_id)}</small>
                </dd>
              </div>
              <div>
                <dt>Customer</dt>
                <dd>
                  Customer
                  <small class="mono">{shortId(live.customer_id)}</small>
                </dd>
              </div>
              <div>
                <dt>Rider</dt>
                <dd>
                  {live.rider?.name || (live.rider_id ? "Assigned rider" : "Not assigned")}
                  {live.rider_id && <small class="mono">{shortId(live.rider_id)}</small>}
                  {hasRider && live.rider && <small>{live.rider.online ? "online" : "offline"}</small>}
                </dd>
              </div>
              <div>
                <dt>Promised by</dt>
                <dd>{live.promised_at ? formatClock(live.promised_at) : "—"}</dd>
              </div>
              <div>
                <dt>Distance left</dt>
                <dd>{live.status === "DELIVERED" ? "0 m" : formatKm(live.distance_remaining_km)}</dd>
              </div>
              <div>
                <dt>Payment</dt>
                <dd>
                  {paid ? money(live.paid_amount ?? live.total, currency) : "Pending"}
                  {live.payment_id && <small class="mono">{shortId(live.payment_id, 10)}</small>}
                </dd>
              </div>
            </dl>
          </section>

          <section class="drawer-section">
            <h3 class="section-title">
              Items & payment
              <span class="section-meta">{plural(itemCount(live), "item")}</span>
            </h3>
            <ul class="item-list">
              {(live.items ?? []).map((item, index) => (
                <li key={index}>
                  <span class="item-qty mono">{item.qty ?? 1}×</span>
                  <span class="item-name">{item.name || `Item ${index + 1}`}</span>
                  {typeof item.price === "number" && <span class="item-price mono">{money((item.price ?? 0) * (item.qty ?? 1), currency)}</span>}
                </li>
              ))}
              {(live.items ?? []).length === 0 && <li class="item-empty">No line items on this order</li>}
            </ul>
            <div class="totals">
              <div class="total-row">
                <span>Order total</span>
                <span class="mono">{money(live.total, currency)}</span>
              </div>
              {(live.surge_fee ?? 0) > 0 && (
                <div class="total-row total-row-accent">
                  <span>Surge fee ({live.surge_multiplier}× {live.surge_level})</span>
                  <span class="mono">+{money(live.surge_fee, currency)}</span>
                </div>
              )}
              {(live.surge_fee ?? 0) > 0 && (
                <div class="total-row total-row-strong">
                  <span>Customer total with surge</span>
                  <span class="mono">{money(live.total_with_surge, currency)}</span>
                </div>
              )}
              <div class="total-row total-row-rider">
                <span>Rider payout{live.surge && live.surge.surge_bonus > 0 ? ` · incl. ${money(live.surge.surge_bonus, currency)} surge bonus` : ""}</span>
                <span class="mono">{money(live.rider_payout, currency)}</span>
              </div>
            </div>
            <p class="fine-print">
              Order total stays {money(live.total, currency)} — surge lives in separate fields and never rewrites the customer total.
            </p>
          </section>

          <section class="drawer-section">
            <h3 class="section-title">Timeline</h3>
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
          </section>

          <section class="drawer-section drawer-support">
            <div class="section-head">
              <h3 class="section-title">
                <span class="ai-chip">
                  <Icon name="sparkles" size={13} />
                </span>
                Ask Tomato AI
              </h3>
              <span class="section-meta">Grounded support</span>
            </div>
            <SupportChat
              city={city}
              token={token}
              orderId={live.id}
              compact
              greeting="Ask me about this order — I read its live status, rider pings, offer history and delay signals before answering."
            />
          </section>

          <details class="drawer-events">
            <summary>
              <span>
                <Icon name="radio" size={14} />
                Live event stream
                <span class={`stream-dot stream-${streamState}`} />
              </span>
              <span class="section-meta">{events.length > 0 ? `${events.length} event${events.length === 1 ? "" : "s"}` : "waiting"}</span>
            </summary>
            {events.length === 0 ? (
              <p class="drawer-events-empty">The snapshot has been delivered. Status changes, payment events and rider pings will show up here as they happen.</p>
            ) : (
              <ul class="event-log">
                {events.map((event, index) => (
                  <li key={`${event.type}-${event.time}-${index}`} class={`event-row event-${event.type}`}>
                    <time class="mono">{formatClockSeconds(event.time)}</time>
                    <span class="event-type">{EVENT_LABELS[event.type] ?? event.type}</span>
                    {event.note && <span class="event-note">{event.note}</span>}
                  </li>
                ))}
              </ul>
            )}
          </details>
        </div>
      </div>
    </div>
  );
}

function midpoint(a: LatLng, b: LatLng): LatLng {
  return { lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2 };
}

function heroLine(order: Order): string {
  switch (order.status) {
    case "PLACED":
      return order.paid || order.payment_status === "SUCCEEDED"
        ? "Paid and waiting for the restaurant to accept."
        : "Placed, awaiting a signed payment webhook.";
    case "ACCEPTED":
      return "The kitchen has accepted and is preparing this order.";
    case "READY":
      return order.rider_id
        ? `${order.rider?.name || "A rider"} is heading to the kitchen for pickup.`
        : "Packed and hot — dispatch is offering it to riders.";
    case "PICKED_UP":
      return `${order.rider?.name || "The rider"} picked it up and is on the way to the customer.`;
    case "DELIVERED":
      return order.batch_size && order.batch_size > 1 ? `Delivered as stop ${order.route_sequence} of a ${order.batch_size}-order batch.` : "Delivered to the customer.";
    case "CANCELLED":
      return order.cancel_reason ? `Cancelled — ${order.cancel_reason}` : "This order was cancelled.";
    default:
      return order.status;
  }
}

function etaHeadline(order: Order): string {
  if (order.status === "DELIVERED") return "0 min";
  if (order.status === "CANCELLED") return "—";
  if (order.status === "PLACED") return etaText(remainingEta(order, serverNow())) === "—" ? "—" : `~${Math.max(1, Math.round((order.eta_seconds ?? 0) / 60))} min`;
  if (typeof order.eta_seconds === "number" && order.eta_seconds <= 0) return "now";
  return order.eta_minutes !== null && order.eta_minutes !== undefined ? `${Math.max(1, Math.round(order.eta_minutes))} min` : "—";
}

function etaSubline(order: Order, restaurantPoint: LatLng | null): string {
  if (order.status === "DELIVERED") return "Completed";
  if (order.status === "CANCELLED") return "No ETA";
  const parts: string[] = [];
  if (order.eta_at) parts.push(`ETA ${formatClock(order.eta_at)}`);
  if (typeof order.distance_remaining_km === "number" && order.distance_remaining_km > 0) parts.push(formatKm(order.distance_remaining_km));
  if (restaurantPoint && order.status === "PLACED") parts.push("starts when accepted");
  return parts.join(" · ") || "Live estimate";
}

/** Small live-updating ETA shown inside the drawer hero. */
export function DrawerEtaBadge({ order }: { order: Order }) {
  const now = useNow(1000);
  const seconds = remainingEta(order, now);
  if (seconds === null) return null;
  return <span class="mono">{etaText(seconds)}</span>;
}
