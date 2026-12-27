import type { LatLng } from "./types";
import { destination, loadValue, saveValue } from "./utils";

export type WaterKind = "river" | "coast" | "lake" | "none";

export interface CityPreset {
  id: string;
  label: string;
  shard: string;
  center: LatLng;
  bearing: number;
  /** Visual map style key — aliases like "blr" share the Bengaluru street map. */
  styleId: string;
  seed: number;
  gridAngle: number;
  water: WaterKind;
  districts: string[];
}

export const CITY_PRESETS: CityPreset[] = [
  {
    id: "default",
    label: "Bengaluru",
    shard: "default",
    center: { lat: 12.9716, lng: 77.5946 },
    bearing: 48,
    styleId: "default",
    seed: 11,
    gridAngle: -14,
    water: "lake",
    districts: ["Indiranagar", "MG Road", "Koramangala", "Domlur", "Shivajinagar", "Richmond Town", "Ulsoor"],
  },
  {
    id: "del",
    label: "New Delhi",
    shard: "del",
    center: { lat: 28.6139, lng: 77.209 },
    bearing: 62,
    styleId: "del",
    seed: 23,
    gridAngle: 3,
    water: "river",
    districts: ["Connaught Place", "Karol Bagh", "Lodhi Colony", "Saket", "Civil Lines", "Chanakyapuri", "Hauz Khas"],
  },
  {
    id: "mum",
    label: "Mumbai",
    shard: "mum",
    center: { lat: 19.076, lng: 72.8777 },
    bearing: 55,
    styleId: "mum",
    seed: 37,
    gridAngle: 9,
    water: "coast",
    districts: ["Bandra West", "Lower Parel", "Colaba", "Worli", "Andheri", "Dadar", "Malabar Hill"],
  },
  {
    id: "pun",
    label: "Pune",
    shard: "pun",
    center: { lat: 18.5204, lng: 73.8567 },
    bearing: 60,
    styleId: "pun",
    seed: 41,
    gridAngle: 24,
    water: "river",
    districts: ["Koregaon Park", "Kalyani Nagar", "Baner", "Camp", "Kothrud", "Viman Nagar", "Deccan"],
  },
  {
    id: "hyd",
    label: "Hyderabad",
    shard: "hyd",
    center: { lat: 17.385, lng: 78.4867 },
    bearing: 52,
    styleId: "hyd",
    seed: 53,
    gridAngle: -7,
    water: "lake",
    districts: ["Banjara Hills", "Jubilee Hills", "Gachibowli", "Madhapur", "Begumpet", "Charminar", "Hitec City"],
  },
];

const BY_ID = new Map(CITY_PRESETS.map((c) => [c.id, c]));
const BY_STYLE = new Map(CITY_PRESETS.map((c) => [c.styleId, c]));

/** Normalize a city / shard id exactly like the Worker does. Returns "" when invalid. */
export function normalizeCityId(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  const cleaned = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned;
}

export function humanizeCity(id: string): string {
  const preset = BY_ID.get(id);
  if (preset) return preset.label;
  if (id === "blr") return "Bengaluru";
  return id
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Resolve a shard id to its city preset. Known cities keep their street style; aliases such
 * as "blr" or custom shards reuse the default Bengaluru-style map at the same coordinates.
 */
export function cityPreset(id: string): CityPreset {
  const normalized = normalizeCityId(id) || "default";
  const direct = BY_ID.get(normalized);
  if (direct) return direct;
  const base = BY_STYLE.get(normalized) ?? (normalized === "blr" ? BY_ID.get("default")! : BY_ID.get("default")!);
  return {
    ...base,
    id: normalized,
    shard: normalized,
    label: humanizeCity(normalized),
  };
}

export function cityStylesForSelector(): CityPreset[] {
  return CITY_PRESETS;
}

/**
 * A deterministic, spread-out point around the city center for each scenario run. Each call
 * advances a golden-angle ring so consecutive demo actors and kitchens do not stack on top
 * of one another (or on top of riders from an earlier run).
 */
export function nextDemoSpot(cityId: string): LatLng {
  const preset = cityPreset(cityId);
  const key = `tomato:spot:${preset.id}`;
  const index = (loadValue<number>(key, 0) || 0) + 1;
  saveValue(key, index);
  const angle = (index * 137.508 + preset.seed * 7.31) % 360;
  const radiusKm = 1.25 + (index % 3) * 0.5;
  return destination(preset.center, radiusKm, angle);
}

/** Deterministic pseudo-random number in [0,1) from a string, useful for stable jitter. */
export function hashUnit(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 100000) / 100000;
}
