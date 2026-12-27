import type { LatLng, Order } from "./types";

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export function shortId(id: string | null | undefined, length = 6): string {
  if (!id) return "—";
  const body = id.includes("_") ? id.slice(id.indexOf("_") + 1) : id;
  return `#${body.slice(-length)}`;
}

export function money(value: number | null | undefined, currency = "USD"): string {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 2 }).format(Number(value));
  } catch {
    return `$${Number(value).toFixed(2)}`;
  }
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function loadValue<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function saveValue(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable */
  }
}

export function removeValue(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

export function formatClock(value: string | number | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function formatClockSeconds(value: string | number | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function relativeTime(value: string | number | null | undefined, now = Date.now()): string {
  if (!value) return "—";
  const t = typeof value === "number" ? value : new Date(value).getTime();
  if (Number.isNaN(t)) return "—";
  const diff = Math.max(0, Math.round((now - t) / 1000));
  if (diff < 5) return "just now";
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  return `${Math.floor(diff / 3600)}h ago`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** Remaining ETA in seconds based on eta_at (preferred) or stored eta_seconds. */
export function remainingEta(order: Order | null | undefined, now: number): number | null {
  if (!order) return null;
  if (order.status === "DELIVERED") return 0;
  if (order.status === "CANCELLED") return null;
  if (order.eta_at) {
    const at = new Date(order.eta_at).getTime();
    if (!Number.isNaN(at)) return Math.max(0, Math.round((at - now) / 1000));
  }
  if (typeof order.eta_seconds === "number") return Math.max(0, order.eta_seconds);
  return null;
}

export function etaText(seconds: number | null): string {
  if (seconds === null) return "—";
  if (seconds <= 0) return "now";
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins >= 60) return `${Math.floor(mins / 60)}h ${mins % 60}m`;
  return secs > 0 && mins < 10 ? `${mins}m ${String(secs).padStart(2, "0")}s` : `${mins} min`;
}

export function etaHeadline(seconds: number | null): { value: string; unit: string } {
  if (seconds === null) return { value: "—", unit: "" };
  if (seconds <= 0) return { value: "0", unit: "now" };
  if (seconds < 60) return { value: String(seconds), unit: "sec" };
  const mins = Math.round(seconds / 60);
  return { value: String(mins), unit: "min" };
}

export function surgeTone(level: string | undefined): string {
  switch ((level || "NORMAL").toUpperCase()) {
    case "EXTREME":
      return "red";
    case "HIGH":
      return "amber";
    case "ELEVATED":
      return "orange";
    default:
      return "gray";
  }
}

export function statusTone(status: string): string {
  switch (status) {
    case "PLACED":
      return "gray";
    case "ACCEPTED":
      return "blue";
    case "READY":
      return "amber";
    case "PICKED_UP":
      return "violet";
    case "DELIVERED":
      return "green";
    case "CANCELLED":
      return "red";
    default:
      return "gray";
  }
}

export function humanStatus(order: Order): string {
  if (order.status === "PLACED") return order.payment_status === "SUCCEEDED" ? "Waiting for restaurant" : "Awaiting payment";
  if (order.status === "ACCEPTED") return "In the kitchen";
  if (order.status === "READY") return order.rider_id ? "Rider heading to pickup" : "Ready — finding a rider";
  if (order.status === "PICKED_UP") return "On the way to you";
  if (order.status === "DELIVERED") return "Delivered";
  if (order.status === "CANCELLED") return "Cancelled";
  return order.status;
}

export function durationText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${String(s % 60).padStart(2, "0")}s`;
}

export function decodeJwt(token: string): { sub?: string; role?: string; name?: string; exp?: number } | null {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const padded = part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (part.length % 4)) % 4);
    const json = decodeURIComponent(
      Array.from(atob(padded))
        .map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`)
        .join(""),
    );
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/** Great-circle destination helper (same formula as backend) for demo routes. */
export function destination(origin: LatLng, distanceKm: number, bearingDeg: number): LatLng {
  const R = 6371.0088;
  const d = distanceKm / R;
  const br = (bearingDeg * Math.PI) / 180;
  const lat1 = (origin.lat * Math.PI) / 180;
  const lng1 = (origin.lng * Math.PI) / 180;
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(br));
  const lng2 = lng1 + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
  return { lat: (lat2 * 180) / Math.PI, lng: ((((lng2 * 180) / Math.PI + 180) % 360) + 360) % 360 - 180 };
}

export function lerp(a: LatLng, b: LatLng, t: number): LatLng {
  return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
}

/** Slightly curved point along a route (quadratic bezier with a perpendicular bow). */
export function routePoint(a: LatLng, b: LatLng, t: number, bow = 0.12): LatLng {
  const base = lerp(a, b, t);
  const dx = b.lng - a.lng;
  const dy = b.lat - a.lat;
  const bend = Math.sin(Math.PI * t) * bow;
  return { lat: base.lat + dx * bend, lng: base.lng - dy * bend };
}

export function centerOf(points: LatLng[]): LatLng {
  if (points.length === 0) return { lat: 0, lng: 0 };
  const lat = points.reduce((sum, p) => sum + p.lat, 0) / points.length;
  const lng = points.reduce((sum, p) => sum + p.lng, 0) / points.length;
  return { lat, lng };
}

export const REASON_LABELS: Record<string, string> = {
  PAYMENT_PENDING: "Payment still pending",
  AWAITING_RESTAURANT_ACCEPTANCE: "Waiting for restaurant",
  RESTAURANT_NOT_ACCEPTED: "Restaurant hasn't accepted",
  PREPARING: "Being prepared",
  PREPARATION_DELAY: "Prep is running long",
  DISPATCHING: "Queued for dispatch",
  AWAITING_RIDER_RESPONSE: "Waiting on rider response",
  RIDER_OFFER_TIMEOUT: "Rider offer timed out",
  NO_RIDER_AVAILABLE: "No rider available nearby",
  RIDER_ASSIGNED: "Rider heading to pickup",
  RIDER_OFFLINE: "Rider went offline",
  RIDER_SIGNAL_LOST: "Rider signal lost",
  RIDER_EN_ROUTE_LATE: "ETA past promised time",
  ON_THE_WAY: "On the way",
  DELIVERED_ON_TIME: "Delivered on time",
  DELIVERED_LATE: "Delivered late",
  ALREADY_CANCELLED: "Cancelled",
  LATE_DUE_TO_RESTAURANT_ACCEPTANCE: "Slow restaurant acceptance",
  LATE_DUE_TO_PREPARATION: "Slow preparation",
  LATE_DUE_TO_DISPATCH: "Slow rider assignment",
  LATE_DUE_TO_PICKUP: "Slow pickup",
  LATE_DUE_TO_DELIVERY: "Slow delivery leg",
};

export function reasonLabel(code: string | undefined): string {
  if (!code) return "Delay signal";
  return REASON_LABELS[code] || code.replaceAll("_", " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
}

export function initials(name: string | null | undefined, fallback = "?"): string {
  const text = (name || "").trim();
  if (!text) return fallback;
  const parts = text.split(/[\s_-]+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function percent(value: number, total: number): number {
  if (!total || total <= 0) return 0;
  return clamp01(value / total);
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to legacy copy */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function greeting(date = new Date()): string {
  const hour = date.getHours();
  if (hour < 5) return "Still up";
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

export function formatKm(km: number | null | undefined): string {
  if (km === null || km === undefined || !Number.isFinite(Number(km))) return "—";
  const value = Number(km);
  if (value < 1) return `${Math.round(value * 1000)} m`;
  return `${value.toFixed(1)} km`;
}

export function formatCount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return "0";
  return new Intl.NumberFormat("en-US").format(Number(n));
}

export function safeJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function haversineKm(a: LatLng, b: LatLng): number {
  const R = 6371.0088;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Move `distanceKm` from `from` towards `to`; returns the new point and whether we arrived. */
export function stepToward(from: LatLng, to: LatLng, distanceKm: number): { point: LatLng; arrived: boolean } {
  const total = haversineKm(from, to);
  if (total <= distanceKm || total < 0.001) return { point: { lat: to.lat, lng: to.lng }, arrived: true };
  const t = distanceKm / total;
  return { point: { lat: from.lat + (to.lat - from.lat) * t, lng: from.lng + (to.lng - from.lng) * t }, arrived: false };
}
