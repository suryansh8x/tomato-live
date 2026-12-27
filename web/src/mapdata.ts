import { cityPreset, type CityPreset } from "./cities";

export interface MapLabel {
  x: number;
  y: number;
  text: string;
  kind: "district" | "water";
}

export interface CityMapData {
  key: string;
  styleId: string;
  /** Inner SVG markup in local kilometres: x = east, y = south. */
  markup: string;
  labels: MapLabel[];
  /** Half-extent of the generated grid in km (inscribed circle). */
  radiusKm: number;
}

const CELL = 0.62;
const HALF = 14;
const EXT = HALF * CELL;

const DISTRICT_OFFSETS: Array<[number, number]> = [
  [1.9, -1.35],
  [-1.95, 1.55],
  [2.8, 1.7],
  [-2.75, -1.55],
  [0.4, 2.75],
  [-3.35, 0.55],
  [1.35, -2.9],
];

function r2(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function waterMarkup(preset: CityPreset): { svg: string; labels: MapLabel[] } {
  const labels: MapLabel[] = [];
  if (preset.water === "river") {
    const mirrored = preset.seed % 2 === 0;
    const sx = mirrored ? -1 : 1;
    const path = `M ${-10.8 * sx} -4.4 C ${-6.8 * sx} -3.3, ${-5.4 * sx} 0.1, ${-2.4 * sx} 1.85 S ${3.6 * sx} 3.15, ${6.3 * sx} 1.75 S ${9.4 * sx} 1.0, ${10.8 * sx} 2.3`;
    const svg =
      `<path d="${path}" fill="none" stroke="var(--map-water-edge)" stroke-width="0.8" stroke-linecap="round"/>` +
      `<path d="${path}" fill="none" stroke="var(--map-water)" stroke-width="0.66" stroke-linecap="round"/>` +
      `<path d="${path}" fill="none" stroke="var(--map-water-light)" stroke-width="0.14" stroke-linecap="round" stroke-dasharray="0.5 2.4" opacity=".7"/>` +
      // three bridges across the river
      `<g fill="none" stroke-linecap="round">` +
      `<path d="M ${-4.9 * sx} -1.2 L ${-4.3 * sx} 3.2" stroke="var(--map-road-edge)" stroke-width="0.19"/>` +
      `<path d="M ${-4.9 * sx} -1.2 L ${-4.3 * sx} 3.2" stroke="var(--map-road)" stroke-width="0.11"/>` +
      `<path d="M ${0.6 * sx} 0.3 L ${1.5 * sx} 5.0" stroke="var(--map-road-edge)" stroke-width="0.19"/>` +
      `<path d="M ${0.6 * sx} 0.3 L ${1.5 * sx} 5.0" stroke="var(--map-road)" stroke-width="0.11"/>` +
      `<path d="M ${6.3 * sx} -1.4 L ${7.0 * sx} 4.0" stroke="var(--map-road-edge)" stroke-width="0.19"/>` +
      `<path d="M ${6.3 * sx} -1.4 L ${7.0 * sx} 4.0" stroke="var(--map-road)" stroke-width="0.11"/>` +
      `</g>`;
    labels.push({ x: 5.1 * sx, y: 3.45, text: "Riverfront", kind: "water" });
    return { svg, labels };
  }
  if (preset.water === "coast") {
    const svg =
      `<path d="M -10.6 -9.6 L -4.9 -9.6 C -3.9 -5.9, -5.9 -2.9, -4.5 0.1 C -3.4 2.7, -5.4 5.7, -4.1 9.6 L -10.6 9.6 Z" fill="var(--map-water)" stroke="var(--map-water-edge)" stroke-width="0.1"/>` +
      `<path d="M -9.6 -7 C -8.2 -6.6, -7.6 -5.4, -8.4 -4.4 M -8.8 1.6 C -7.4 2.0, -7.2 3.2, -8.0 4.2 M -7.6 6.2 C -6.4 6.6, -6.2 7.6, -6.9 8.4" fill="none" stroke="var(--map-water-light)" stroke-width="0.08" stroke-linecap="round" opacity=".8"/>` +
      `<path d="M -5.2 -8.4 C -4.5 -5.6, -6.0 -2.9, -4.9 -0.2 C -4.0 2.3, -5.6 5.4, -4.7 8.8" fill="none" stroke="var(--map-water-light)" stroke-width="0.06" stroke-linecap="round" opacity=".55"/>`;
    labels.push({ x: -7.0, y: 3.0, text: "Harbour", kind: "water" });
    return { svg, labels };
  }
  if (preset.water === "lake") {
    const east = preset.seed % 2 !== 0;
    const sx = east ? 1 : -1;
    const cx = 2.75 * sx;
    const cy = -1.35;
    const place = (dx: number, dy: number) => `${r2(cx + dx)} ${r2(cy + dy)}`;
    const blob = `M ${place(-1.55, 0.15)} C ${place(-1.35, -0.85)} ${place(-0.35, -1.35)} ${place(0.5, -1.2)} C ${place(1.45, -1.05)} ${place(1.95, -0.35)} ${place(1.6, 0.4)} C ${place(1.3, 1.05)} ${place(0.35, 1.35)} ${place(-0.45, 1.08)} C ${place(-1.05, 0.9)} ${place(-1.7, 0.75)} ${place(-1.55, 0.15)} Z`;
    const svg =
      `<path d="${blob}" fill="var(--map-park)" opacity=".55" transform="translate(${r2(cx * 0.04)} ${r2(cy * 0.04)}) scale(1.06)"/>` +
      `<path d="${blob}" fill="var(--map-water)" stroke="var(--map-water-edge)" stroke-width="0.085"/>` +
      `<path d="M ${place(-0.85, -0.2)} C ${place(-0.35, -0.6)} ${place(0.35, -0.65)} ${place(0.85, -0.25)}" fill="none" stroke="var(--map-water-light)" stroke-width="0.07" stroke-linecap="round" opacity=".75"/>`;
    labels.push({ x: cx, y: cy + 0.05, text: "Lake", kind: "water" });
    return { svg, labels };
  }
  return { svg: "", labels };
}

function buildMap(preset: CityPreset): CityMapData {
  const blocks: string[] = [];
  const seed = preset.seed * 7919;

  for (let j = -HALF; j < HALF; j++) {
    for (let i = -HALF; i < HALF; i++) {
      const rand = rng((seed + (i + 64) * 73856093) ^ ((j + 64) * 19349663));
      const tile = rand();
      const bx = i * CELL + 0.075;
      const by = j * CELL + 0.075;
      const bw = CELL - 0.15;
      const inner = Math.max(Math.abs(i), Math.abs(j));
      const detailed = inner <= 9;

      if (tile < 0.055) {
        blocks.push(
          `<rect x="${r2(bx)}" y="${r2(by)}" width="${r2(bw)}" height="${r2(bw)}" rx="0.11" fill="var(--map-park)"/>`,
        );
        const trees = 2 + Math.floor(rand() * 3);
        for (let t = 0; t < trees; t++) {
          const tx = bx + 0.09 + rand() * (bw - 0.18);
          const ty = by + 0.09 + rand() * (bw - 0.18);
          const tr = 0.035 + rand() * 0.035;
          blocks.push(
            `<circle cx="${r2(tx)}" cy="${r2(ty)}" r="${r2(tr)}" fill="var(--map-park-deep)" opacity=".55"/>`,
          );
        }
        continue;
      }

      if (tile < 0.085) {
        blocks.push(
          `<rect x="${r2(bx)}" y="${r2(by)}" width="${r2(bw)}" height="${r2(bw)}" rx="0.07" fill="var(--map-plaza)"/>` +
            `<rect x="${r2(bx + 0.09)}" y="${r2(by + 0.09)}" width="${r2(bw - 0.18)}" height="${r2(bw - 0.18)}" rx="0.04" fill="none" stroke="var(--map-plaza-line)" stroke-width="0.022"/>`,
        );
        continue;
      }

      const fill = rand() < 0.52 ? "var(--map-block)" : "var(--map-block-2)";
      const rx = 0.032 + rand() * 0.045;
      blocks.push(
        `<rect x="${r2(bx)}" y="${r2(by)}" width="${r2(bw)}" height="${r2(bw)}" rx="${r2(rx)}" fill="${fill}"/>`,
      );

      if (detailed) {
        const gap = 0.026;
        const pad = 0.052;
        const half = (bw - pad * 2 - gap) / 2;
        for (let pj = 0; pj < 2; pj++) {
          for (let pi = 0; pi < 2; pi++) {
            if (rand() < 0.24) continue;
            const w = half * (0.68 + rand() * 0.32);
            const h = half * (0.68 + rand() * 0.32);
            const px = bx + pad + pi * (half + gap) + (half - w) * rand();
            const py = by + pad + pj * (half + gap) + (half - h) * rand();
            const tone = rand() < 0.3 ? "var(--map-building-2)" : "var(--map-building)";
            blocks.push(
              `<rect x="${r2(px)}" y="${r2(py)}" width="${r2(w)}" height="${r2(h)}" rx="0.022" fill="${tone}"/>`,
            );
          }
        }
      }
    }
  }

  let minorD = "";
  let majorD = "";
  for (let k = -HALF; k <= HALF; k++) {
    const c = k * CELL;
    const seg = `M${r2(-EXT)} ${r2(c)}H${r2(EXT)}M${r2(c)} ${r2(-EXT)}V${r2(EXT)}`;
    if (k % 4 === 0) majorD += seg;
    else minorD += seg;
  }

  const highwayA = "M -10.9 -2.35 C -5.6 -1.75, -2.2 0.55, 0.9 1.35 S 6.3 2.35, 10.9 4.3";
  const highwayB = "M 2.7 -10.9 C 1.95 -6.1, 2.2 -2.2, 0.9 1.35 S -1.8 6.5, -3.5 10.9";
  const highwayC = "M -9.8 6.9 C -4.6 5.1, -1.6 3.8, 0.9 1.35 S 5.6 -2.6, 9.9 -6.6";

  const roads =
    `<g fill="none" stroke-linecap="round" stroke-linejoin="round">` +
    `<path d="${minorD}" stroke="var(--map-road-edge)" stroke-width="0.075"/>` +
    `<path d="${majorD}" stroke="var(--map-road-edge)" stroke-width="0.15"/>` +
    `<path d="${highwayA}" stroke="var(--map-road-edge)" stroke-width="0.24"/>` +
    `<path d="${highwayB}" stroke="var(--map-road-edge)" stroke-width="0.24"/>` +
    `<path d="${highwayC}" stroke="var(--map-road-edge)" stroke-width="0.2"/>` +
    `<path d="${minorD}" stroke="var(--map-road)" stroke-width="0.046"/>` +
    `<path d="${majorD}" stroke="var(--map-road)" stroke-width="0.1"/>` +
    `<path d="${highwayA}" stroke="var(--map-road-bright)" stroke-width="0.165"/>` +
    `<path d="${highwayB}" stroke="var(--map-road-bright)" stroke-width="0.165"/>` +
    `<path d="${highwayC}" stroke="var(--map-road-bright)" stroke-width="0.135"/>` +
    `<path d="${highwayA}" stroke="var(--map-road-line)" stroke-width="0.018" stroke-dasharray="0.16 0.18" opacity=".75"/>` +
    `<path d="${highwayB}" stroke="var(--map-road-line)" stroke-width="0.018" stroke-dasharray="0.16 0.18" opacity=".75"/>` +
    `</g>`;

  const water = waterMarkup(preset);

  const markup =
    `<g transform="rotate(${preset.gridAngle})">` +
    blocks.join("") +
    roads +
    `</g>` +
    water.svg;

  const labels: MapLabel[] = preset.districts.slice(0, DISTRICT_OFFSETS.length).map((text, index) => {
    const [ox, oy] = DISTRICT_OFFSETS[index];
    return { x: ox, y: oy, text: text.toUpperCase(), kind: "district" as const };
  });
  labels.push(...water.labels);

  return { key: preset.styleId, styleId: preset.styleId, markup, labels, radiusKm: EXT };
}

const cache = new Map<string, CityMapData>();

export function getCityMap(cityId: string): CityMapData {
  const preset = cityPreset(cityId);
  const key = preset.styleId;
  let data = cache.get(key);
  if (!data) {
    data = buildMap(preset);
    cache.set(key, data);
  }
  return data;
}

/** Convert lat/lng to local map km (x = east, y = south) around the city center. */
export function toMapKm(latlng: { lat: number; lng: number }, center: { lat: number; lng: number }): { x: number; y: number } {
  const kmPerLng = 111.32 * Math.cos((center.lat * Math.PI) / 180);
  return { x: (latlng.lng - center.lng) * kmPerLng, y: (center.lat - latlng.lat) * 110.574 };
}

export function fromMapKm(x: number, y: number, center: { lat: number; lng: number }): { lat: number; lng: number } {
  const kmPerLng = 111.32 * Math.cos((center.lat * Math.PI) / 180);
  return { lat: center.lat - y / 110.574, lng: center.lng + x / kmPerLng };
}
