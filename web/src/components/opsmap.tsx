import { serverNow } from "../api";
import type { Order } from "../types";
import { etaText, humanStatus, plural, remainingEta, shortId } from "../utils";
import { Icon } from "./Icon";
import type { MapMarker, MapRoute } from "./MapView";
import { statusLabel } from "./ui";

const ACTIVE = new Set(["PLACED", "ACCEPTED", "READY", "PICKED_UP"]);

function statusRank(status: string): number {
  if (status === "READY") return 3;
  if (status === "ACCEPTED") return 2;
  if (status === "PLACED") return 1;
  return 0;
}

export interface OpsMapModel {
  markers: MapMarker[];
  routes: MapRoute[];
}

/**
 * Build map markers for the dispatch console:
 * - unassigned orders cluster on their kitchen (count badge, highest-urgency colour)
 * - assigned orders become drop-off pins with rider markers per rider
 * - the selected order adds its kitchen, drop-off, rider and live route lines
 */
export function buildOpsMapModel(orders: Order[], selected: Order | null, onSelect: (orderId: string) => void): OpsMapModel {
  const markers: MapMarker[] = [];
  const routes: MapRoute[] = [];
  const active = orders.filter((order) => ACTIVE.has(order.status));
  const selectedId = selected?.id ?? null;

  // 1. Cluster unassigned orders by kitchen.
  const clusters = new Map<string, Order[]>();
  for (const order of active) {
    if (order.id === selectedId || order.rider_id) continue;
    const key = order.restaurant_id ?? order.restaurant?.id ?? "unknown";
    const list = clusters.get(key);
    if (list) list.push(order);
    else clusters.set(key, [order]);
  }
  for (const [key, list] of clusters) {
    const lat = list[0].restaurant?.lat;
    const lng = list[0].restaurant?.lng;
    if (typeof lat !== "number" || typeof lng !== "number") continue;
    const sorted = list
      .slice()
      .sort((a, b) => statusRank(b.status) - statusRank(a.status) || Date.parse(b.created_at ?? "") - Date.parse(a.created_at ?? ""));
    const top = sorted[0];
    const readyCount = list.filter((order) => order.status === "READY").length;
    const tone = top.status === "READY" ? "amber" : top.status === "ACCEPTED" ? "blue" : "gray";
    markers.push({
      id: `cluster-${key}`,
      kind: "restaurant",
      lat,
      lng,
      tone,
      icon: "store",
      count: list.length,
      label: top.restaurant?.name || `Kitchen ${shortId(key)}`,
      sublabel:
        list.length === 1
          ? `${shortId(top.id)} · ${statusLabel(top.status)}${top.status === "READY" ? " · finding a rider" : ""}`
          : `${list.length} orders · ${readyCount > 0 ? `${readyCount} ready to dispatch` : `${statusLabel(top.status)} (oldest stage)`}`,
      onClick: () => onSelect(top.id),
    });
  }

  // 2. Assigned active orders → drop-off pins and rider positions.
  const riders = new Map<string, { lat: number; lng: number; name: string; online: boolean; orders: Order[] }>();
  for (const order of active) {
    if (!order.rider_id || order.id === selectedId) continue;
    const rLat = order.rider_location?.lat ?? order.rider_lat ?? null;
    const rLng = order.rider_location?.lng ?? order.rider_lng ?? null;
    if (typeof rLat === "number" && typeof rLng === "number") {
      const existing = riders.get(order.rider_id) ?? {
        lat: rLat,
        lng: rLng,
        name: order.rider?.name || "Rider",
        online: order.rider_location?.online !== false,
        orders: [],
      };
      existing.lat = rLat;
      existing.lng = rLng;
      existing.online = order.rider_location?.online !== false;
      existing.orders.push(order);
      riders.set(order.rider_id, existing);
    }
    const drop = order.delivery;
    if (drop) {
      const eta = remainingEta(order, serverNow());
      markers.push({
        id: `drop-${order.id}`,
        kind: "dropoff",
        lat: drop.lat,
        lng: drop.lng,
        tone: order.status === "PICKED_UP" ? "violet" : "amber",
        icon: "home",
        label: `${shortId(order.id)} · ${order.batch_size && order.batch_size > 1 ? `batch ${order.route_sequence}/${order.batch_size}` : statusLabel(order.status)}`,
        sublabel:
          order.status === "PICKED_UP"
            ? `${order.rider?.name || "Rider"} is riding · ETA ${etaText(eta)}`
            : `${order.rider?.name || "Rider"} is collecting it`,
        onClick: () => onSelect(order.id),
      });
    }
  }

  // 3. Selected order: full route picture.
  if (selected) {
    const s = selected;
    const completed = s.status === "DELIVERED" || s.status === "CANCELLED";
    const assigned = Boolean(s.rider_id);
    const rLat = s.restaurant?.lat;
    const rLng = s.restaurant?.lng;
    const restPoint = typeof rLat === "number" && typeof rLng === "number" ? { lat: rLat, lng: rLng } : null;
    const dropPoint = s.delivery ?? null;
    const riderLat = s.rider_location?.lat ?? s.rider_lat ?? null;
    const riderLng = s.rider_location?.lng ?? s.rider_lng ?? null;
    const riderPoint = typeof riderLat === "number" && typeof riderLng === "number" ? { lat: riderLat, lng: riderLng } : null;

    if (restPoint) {
      const tone = assigned
        ? "amber"
        : s.status === "READY"
          ? "amber"
          : s.status === "ACCEPTED"
            ? "blue"
            : "gray";
      markers.push({
        id: `sel-rest-${s.id}`,
        kind: assigned ? "restaurant" : "order",
        lat: restPoint.lat,
        lng: restPoint.lng,
        tone: completed ? "gray" : tone,
        icon: "store",
        selected: !assigned && !completed,
        dim: completed,
        label: `${s.restaurant?.name || "Kitchen"} · selected`,
        sublabel: assigned ? `Pickup point · ${shortId(s.id)}` : `${shortId(s.id)} · ${statusLabel(s.status)}${s.status === "PLACED" && !(s.paid || s.payment_status === "SUCCEEDED") ? " · unpaid" : ""}`,
      });
    }

    if (dropPoint && (assigned || completed)) {
      const tone = s.status === "PICKED_UP" ? "violet" : s.status === "DELIVERED" ? "basil" : s.status === "CANCELLED" ? "gray" : "amber";
      const eta = remainingEta(s, serverNow());
      markers.push({
        id: `sel-drop-${s.id}`,
        kind: "dropoff",
        lat: dropPoint.lat,
        lng: dropPoint.lng,
        tone,
        icon: "home",
        selected: !completed,
        dim: completed,
        label: `${shortId(s.id)} · drop-off`,
        sublabel: completed ? humanStatus(s) : `${humanStatus(s)}${eta !== null && s.status !== "READY" ? ` · ETA ${etaText(eta)}` : ""}`,
      });
    }

    if (assigned && s.rider_id) {
      const rEntry = riders.get(s.rider_id);
      if (rEntry) {
        if (!rEntry.orders.some((o) => o.id === s.id)) rEntry.orders.push(s);
        if (riderPoint) {
          rEntry.lat = riderPoint.lat;
          rEntry.lng = riderPoint.lng;
        }
      } else if (riderPoint) {
        riders.set(s.rider_id, {
          lat: riderPoint.lat,
          lng: riderPoint.lng,
          name: s.rider?.name || "Rider",
          online: s.rider_location?.online !== false,
          orders: [s],
        });
      }
    }

    if (restPoint && dropPoint) {
      routes.push({
        id: "sel-delivery",
        from: restPoint,
        to: dropPoint,
        color: s.status === "CANCELLED" ? "var(--tone-gray)" : "var(--tomato)",
        dashed: true,
        width: 3,
        bow: 0.15,
        faded: completed,
      });
    }
    if (riderPoint && restPoint && assigned && s.status === "READY" && !completed) {
      routes.push({
        id: "sel-pickup",
        from: riderPoint,
        to: restPoint,
        color: "var(--tone-amber)",
        dashed: true,
        active: true,
        width: 2.8,
        bow: 0.12,
      });
    }
    if (riderPoint && dropPoint && s.status === "PICKED_UP") {
      routes.push({
        id: "sel-ride",
        from: riderPoint,
        to: dropPoint,
        color: "var(--tomato)",
        active: true,
        width: 3.4,
        bow: 0.13,
      });
    }
  }

  // 4. Riders drawn last so they sit above pins.
  for (const [riderId, entry] of riders) {
    const ids = entry.orders.map((o) => `${shortId(o.id)}`).join(", ");
    markers.push({
      id: `rider-${riderId}`,
      kind: "rider",
      lat: entry.lat,
      lng: entry.lng,
      online: entry.online,
      label: entry.name,
      sublabel: `${plural(entry.orders.length, "active order")}${ids ? ` · ${ids}` : ""}`,
      pulse: entry.orders.some((o) => o.status === "PICKED_UP"),
      selected: selectedId !== null && entry.orders.some((o) => o.id === selectedId),
      onClick: () => {
        const pick = entry.orders.find((o) => o.status === "PICKED_UP") ?? entry.orders[0];
        if (pick) onSelect(pick.id);
      },
    });
  }

  return { markers, routes };
}

export function OpsMapLegend() {
  return (
    <span class="map-legend-inner">
      <span>
        <i class="lg-dot" style={{ background: "var(--tone-gray)" }} />
        Placed
      </span>
      <span>
        <i class="lg-dot" style={{ background: "var(--tone-blue)" }} />
        Accepted
      </span>
      <span>
        <i class="lg-dot" style={{ background: "var(--tone-amber)" }} />
        Ready
      </span>
      <span>
        <i class="lg-dot" style={{ background: "var(--tone-violet)" }} />
        Picked up
      </span>
      <span>
        <i class="lg-bike">
          <Icon name="bike" size={11} strokeWidth={2} />
        </i>
        Rider
      </span>
    </span>
  );
}
