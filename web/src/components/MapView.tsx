import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { cityPreset } from "../cities";
import { getCityMap, toMapKm } from "../mapdata";
import type { LatLng } from "../types";
import { clamp } from "../utils";
import { Icon, iconMarkup, type IconName } from "./Icon";

export interface MapMarker {
  id: string;
  kind: "restaurant" | "dropoff" | "rider" | "order";
  lat: number;
  lng: number;
  label?: string;
  sublabel?: string;
  tone?: string;
  icon?: IconName;
  selected?: boolean;
  dim?: boolean;
  count?: number;
  online?: boolean;
  pulse?: boolean;
  onClick?: () => void;
}

export interface MapRoute {
  id: string;
  from: LatLng;
  to: LatLng;
  color?: string;
  dashed?: boolean;
  active?: boolean;
  width?: number;
  faded?: boolean;
  bow?: number;
}

export interface MapViewProps {
  cityId: string;
  markers: MapMarker[];
  routes?: MapRoute[];
  center?: LatLng;
  height?: number | string;
  className?: string;
  interactive?: boolean;
  controls?: boolean;
  focus?: LatLng | null;
  focusZoom?: number | null;
  autoFitKey?: string;
  /** Include the city center in auto-fit bounds (default true). */
  fitCenter?: boolean;
  hud?: ComponentChildren;
  legend?: ComponentChildren;
  overlay?: ComponentChildren;
  ariaLabel?: string;
}

interface View {
  x: number;
  y: number;
  s: number;
}

const S_MAX = 560;

function minScale(radiusKm: number, w: number, h: number): number {
  return Math.max(14, (0.5 * Math.hypot(w, h)) / (radiusKm * 0.95));
}

function maxScale(w: number, h: number): number {
  return Math.max(minScale(8, w, h) + 1, Math.min(S_MAX, Math.min(w, h) * 1.15));
}

function clampFor(radiusKm: number, view: View, w: number, h: number): View {
  if (!w || !h) return view;
  const sMin = minScale(radiusKm, w, h);
  const s = clamp(view.s, sMin, maxScale(w, h));
  const cornerKm = (0.5 * Math.hypot(w, h)) / s;
  const maxOff = Math.max(0, radiusKm - cornerKm - 0.08);
  return {
    s,
    x: clamp(view.x, -maxOff, maxOff),
    y: clamp(view.y, -maxOff, maxOff),
  };
}

function tooltipOffset(kind: MapMarker["kind"]): number {
  if (kind === "dropoff") return 48;
  return 26;
}

export function MapView(props: MapViewProps) {
  const { cityId, markers, routes = [], interactive = true, controls = true, className, hud, legend, overlay, ariaLabel } = props;
  const preset = useMemo(() => cityPreset(cityId), [cityId]);
  const map = useMemo(() => getCityMap(cityId), [cityId]);
  const center = props.center ?? preset.center;

  const wrapRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [view, setView] = useState<View>({ x: 0, y: 0, s: 90 });
  const [dragging, setDragging] = useState(false);
  const [hover, setHover] = useState<{ marker: MapMarker; x: number; y: number; tx: number; ty: number } | null>(null);

  const viewRef = useRef(view);
  viewRef.current = view;
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const mapRef = useRef(map);
  mapRef.current = map;
  const centerRef = useRef(center);
  centerRef.current = center;
  const markersRef = useRef(markers);
  markersRef.current = markers;
  const routesRef = useRef(routes);
  routesRef.current = routes;
  const fitCenterRef = useRef(props.fitCenter ?? true);
  fitCenterRef.current = props.fitCenter ?? true;

  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; vx: number; vy: number; moved: boolean } | null>(null);
  const draggedRef = useRef(false);

  // Measure the map container.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      if (w > 0 && h > 0) {
        setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  function fit(margin = 0.13): void {
    const { w, h } = sizeRef.current;
    if (!w || !h) return;
    const c = centerRef.current;
    const pts: Array<{ x: number; y: number }> = fitCenterRef.current ? [{ x: 0, y: 0 }] : [];
    for (const m of markersRef.current) pts.push(toMapKm(m, c));
    for (const r of routesRef.current) {
      pts.push(toMapKm(r.from, c));
      pts.push(toMapKm(r.to, c));
    }
    if (pts.length === 0) return;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y);
    }
    const pad = clamp(Math.min(w, h) * margin, 46, 96);
    // Leave a little extra room up top so markers sit clear of the floating HUD pill.
    const topPad = pad + 26;
    const dx = Math.max(0.9, maxX - minX);
    const dy = Math.max(0.9, maxY - minY);
    const s = Math.min((w - pad * 2) / dx, (h - pad - topPad) / dy, 128);
    const shiftY = (topPad - pad) / (2 * s);
    setView(clampFor(mapRef.current.radiusKm, { x: (minX + maxX) / 2, y: (minY + maxY) / 2 - shiftY, s }, w, h));
  }
  const fitRef = useRef(fit);
  fitRef.current = fit;

  // Fit whenever the container gets its first size, the city changes, or data arrives.
  const autoFitKey = props.autoFitKey;
  useEffect(() => {
    if (!size.w || !size.h) return;
    if (props.focus) return;
    fitRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size.w, size.h, autoFitKey, preset.styleId]);

  // Follow a focus point (used while tracking a live order).
  const focusLat = props.focus?.lat ?? null;
  const focusLng = props.focus?.lng ?? null;
  const focusZoom = props.focusZoom ?? null;
  useEffect(() => {
    if (focusLat === null || focusLng === null || !size.w || !size.h) return;
    const km = toMapKm({ lat: focusLat, lng: focusLng }, centerRef.current);
    setView((prev) =>
      clampFor(mapRef.current.radiusKm, { x: km.x, y: km.y, s: focusZoom ?? prev.s }, size.w, size.h),
    );
  }, [focusLat, focusLng, focusZoom, size.w, size.h]);

  // Wheel zoom (non-passive so the page does not scroll while zooming the map).
  useEffect(() => {
    const el = wrapRef.current;
    if (!el || !interactive) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const { w, h } = sizeRef.current;
      if (!w || !h) return;
      const rect = el.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const v = viewRef.current;
      const factor = Math.exp(-Math.max(-60, Math.min(60, event.deltaY)) * 0.0022);
      const raw: View = { x: v.x, y: v.y, s: v.s * factor };
      const sMin = minScale(mapRef.current.radiusKm, w, h);
      const nextS = clamp(v.s * factor, sMin, maxScale(w, h));
      raw.s = nextS;
      const wx = v.x + (px - w / 2) / v.s;
      const wy = v.y + (py - h / 2) / v.s;
      raw.x = wx - (px - w / 2) / nextS;
      raw.y = wy - (py - h / 2) / nextS;
      setView(clampFor(mapRef.current.radiusKm, raw, w, h));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [interactive]);

  function zoomBy(factor: number): void {
    const { w, h } = sizeRef.current;
    if (!w || !h) return;
    const v = viewRef.current;
    setView(clampFor(mapRef.current.radiusKm, { ...v, s: v.s * factor }, w, h));
  }

  function onPointerDown(event: PointerEvent): void {
    if (!interactive) return;
    if (event.button !== 0 && event.pointerType === "mouse") return;
    const target = event.target as Element | null;
    if (target && target.closest && target.closest(".map-ui")) return;
    const v = viewRef.current;
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, vx: v.x, vy: v.y, moved: false };
    (event.currentTarget as Element).setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event: PointerEvent): void {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 4) {
      drag.moved = true;
      setDragging(true);
    }
    if (!drag.moved) return;
    const { w, h } = sizeRef.current;
    const v = viewRef.current;
    setView(clampFor(mapRef.current.radiusKm, { x: drag.vx - dx / v.s, y: drag.vy - dy / v.s, s: v.s }, w, h));
  }

  function endDrag(event: PointerEvent): void {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (drag.moved) {
      draggedRef.current = true;
      window.setTimeout(() => {
        draggedRef.current = false;
      }, 80);
    }
  }

  function onDoubleClick(event: MouseEvent): void {
    if (!interactive) return;
    const el = wrapRef.current;
    const { w, h } = sizeRef.current;
    if (!el || !w || !h) return;
    const rect = el.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;
    const v = viewRef.current;
    const nextS = clamp(v.s * 1.6, minScale(mapRef.current.radiusKm, w, h), maxScale(w, h));
    const wx = v.x + (px - w / 2) / v.s;
    const wy = v.y + (py - h / 2) / v.s;
    setView(clampFor(mapRef.current.radiusKm, { x: wx - (px - w / 2) / nextS, y: wy - (py - h / 2) / nextS, s: nextS }, w, h));
  }

  const w = size.w;
  const h = size.h;
  const project = (latlng: LatLng) => {
    const km = toMapKm(latlng, center);
    return { x: w / 2 + (km.x - view.x) * view.s, y: h / 2 + (km.y - view.y) * view.s };
  };

  const baseTransform = `translate(${w / 2 - view.x * view.s} ${h / 2 - view.y * view.s}) scale(${view.s})`;

  return (
    <div
      ref={wrapRef}
      class={[
        "map",
        interactive && "is-interactive",
        dragging && "is-dragging",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      style={{ height: typeof props.height === "number" ? `${props.height}px` : props.height ?? "420px" }}
    >
      <svg
        class="map-svg"
        width={w || 640}
        height={h || 400}
        viewBox={`0 0 ${w || 640} ${h || 400}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDblClick={onDoubleClick}
        role="img"
        aria-label={ariaLabel ?? "City map"}
      >
        {w > 0 && h > 0 && (
          <>
            <g transform={baseTransform}>
              <g dangerouslySetInnerHTML={{ __html: map.markup }} />
            </g>

            {map.labels.map((label, index) => {
              const x = w / 2 + (label.x - view.x) * view.s;
              const y = h / 2 + (label.y - view.y) * view.s;
              if (x < -80 || x > w + 80 || y < -30 || y > h + 30) return null;
              return (
                <text
                  key={`label-${index}`}
                  class={`map-label map-label-${label.kind}`}
                  x={x}
                  y={y}
                  text-anchor="middle"
                >
                  {label.text}
                </text>
              );
            })}

            {routes.map((route) => {
              const a = project(route.from);
              const b = project(route.to);
              const dx = b.x - a.x;
              const dy = b.y - a.y;
              const dist = Math.hypot(dx, dy);
              if (dist < 3) return null;
              const bow = route.bow ?? 0.16;
              const cx = (a.x + b.x) / 2 - dy * bow;
              const cy = (a.y + b.y) / 2 + dx * bow;
              const d = `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
              const color = route.color ?? "var(--tomato)";
              const width = route.width ?? 3;
              return (
                <g key={route.id} class={`map-route${route.faded ? " is-faded" : ""}`}>
                  <path d={d} fill="none" stroke="var(--map-route-casing)" stroke-width={width + 4} stroke-linecap="round" opacity={route.faded ? 0.35 : 0.9} />
                  <path
                    d={d}
                    fill="none"
                    stroke={color}
                    stroke-width={width}
                    stroke-linecap="round"
                    stroke-dasharray={route.dashed ? "1 8" : undefined}
                    class={route.active ? "route-flow" : undefined}
                    opacity={route.faded ? 0.5 : 1}
                  />
                </g>
              );
            })}

            {markers.map((marker) => {
              const p = project(marker);
              if (p.x < -70 || p.x > w + 70 || p.y < -70 || p.y > h + 90) return null;
              return (
                <MarkerNode
                  key={marker.id}
                  marker={marker}
                  x={p.x}
                  y={p.y}
                  onEnter={(pointerType) => {
                    if (pointerType === "touch") return;
                    setHover({
                      marker,
                      x: p.x,
                      y: p.y,
                      tx: clamp(p.x, Math.min(110, w / 2), Math.max(w - 110, w / 2)),
                      ty: p.y - tooltipOffset(marker.kind),
                    });
                  }}
                  onLeave={(pointerType) => {
                    if (pointerType === "touch") return;
                    setHover((cur) => (cur && cur.marker.id === marker.id ? null : cur));
                  }}
                  onClick={() => {
                    if (draggedRef.current) return;
                    marker.onClick?.();
                  }}
                />
              );
            })}
          </>
        )}
      </svg>

      <div class="map-vignette" aria-hidden="true" />

      {hud && <div class="map-hud map-ui">{hud}</div>}
      {controls && interactive && w > 0 && (
        <div class="map-controls map-ui">
          <button type="button" class="map-ctl" aria-label="Zoom in" onClick={() => zoomBy(1.4)}>
            <Icon name="plus" size={16} />
          </button>
          <button type="button" class="map-ctl" aria-label="Zoom out" onClick={() => zoomBy(1 / 1.4)}>
            <Icon name="minus" size={16} />
          </button>
          <button
            type="button"
            class="map-ctl"
            aria-label="Fit map to results"
            onClick={() => {
              if (props.focus) {
                // Break out of focus-follow by recentering manually on the city center.
                const { w: cw, h: ch } = sizeRef.current;
                const s = minScale(mapRef.current.radiusKm, cw, ch) * 1.15;
                setView(clampFor(mapRef.current.radiusKm, { x: 0, y: 0, s }, cw, ch));
              } else {
                fitRef.current();
              }
            }}
          >
            <Icon name="maximize" size={15} />
          </button>
        </div>
      )}
      {legend && <div class="map-legend map-ui">{legend}</div>}
      {overlay && <div class="map-overlay">{overlay}</div>}

      {hover && (
        <div class="map-tip" style={{ left: `${hover.tx}px`, top: `${hover.ty}px` }}>
          {hover.marker.label && <strong>{hover.marker.label}</strong>}
          {hover.marker.sublabel && <span>{hover.marker.sublabel}</span>}
        </div>
      )}
    </div>
  );
}

interface MarkerNodeProps {
  marker: MapMarker;
  x: number;
  y: number;
  onEnter: (pointerType: string) => void;
  onLeave: (pointerType: string) => void;
  onClick: () => void;
}

function MarkerNode({ marker: m, x, y, onEnter, onLeave, onClick }: MarkerNodeProps) {
  const tone = m.tone ?? "gray";
  const style = { "--tone": `var(--tone-${tone})`, "--tone-soft": `var(--tone-${tone}-soft)` } as Record<string, string>;
  const classes = [
    "mk",
    `mk-${m.kind}`,
    m.selected && "is-selected",
    m.dim && "is-dim",
    m.pulse && "is-pulsing",
    m.onClick && "is-clickable",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <g
      class={classes}
      transform={`translate(${x.toFixed(1)} ${y.toFixed(1)})`}
      style={style}
      onPointerEnter={(event) => onEnter(event.pointerType)}
      onPointerLeave={(event) => onLeave(event.pointerType)}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      {m.selected && m.kind !== "dropoff" && <circle class="mk-halo" r="23" />}
      {m.pulse && <circle class="mk-pulse" r="15" />}

      {m.kind === "rider" && (
        <>
          <ellipse class="mk-shadow" cx="0" cy="13" rx="12" ry="3.5" />
          <g class="mk-scale">
            <circle r="16.5" fill="var(--ink)" />
            <circle r="16.5" fill="none" stroke="#fff" stroke-width="2.4" />
            <svg
              x="-9.5"
              y="-9.5"
              width="19"
              height="19"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#FBF7F0"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              dangerouslySetInnerHTML={{ __html: iconMarkup("bike") }}
            />
            <circle cx="11.5" cy="10.5" r="5" fill={m.online === false ? "var(--tone-gray)" : "var(--basil)"} stroke="#fff" stroke-width="2.2" />
          </g>
        </>
      )}

      {m.kind === "dropoff" && (
        <>
          <g class="mk-scale">
            <path
              class="mk-pin-shadow"
              d="M 0 5 C -2.5 1 -15.5 -7 -15.5 -24.5 A 15.5 15.5 0 1 1 15.5 -24.5 C 15.5 -7 2.5 1 0 5 Z"
              transform="translate(0 2)"
            />
            <path
              class="mk-pin"
              d="M 0 3 C -2.5 -1 -15 -8.5 -15 -25 A 15 15 0 1 1 15 -25 C 15 -8.5 2.5 -1 0 3 Z"
            />
            <circle class="mk-core" cx="0" cy="-25" r="10.6" />
            <svg
              x="-7.5"
              y="-32.5"
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#fff"
              stroke-width="2.2"
              stroke-linecap="round"
              stroke-linejoin="round"
              dangerouslySetInnerHTML={{ __html: iconMarkup(m.icon ?? "home") }}
            />
          </g>
        </>
      )}

      {(m.kind === "restaurant" || m.kind === "order") && (
        <>
          <ellipse class="mk-shadow" cx="0" cy="15" rx="11" ry="3" />
          <g class="mk-scale">
            <circle r="15.5" fill="#fff" />
            <circle r="15.5" fill="none" stroke="var(--tone)" stroke-width="2.8" />
            <svg
              x="-8.5"
              y="-8.5"
              width="17"
              height="17"
              viewBox="0 0 24 24"
              fill="none"
              stroke="var(--tone)"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              dangerouslySetInnerHTML={{ __html: iconMarkup(m.icon ?? "store") }}
            />
            {m.count !== undefined && m.count > 1 && (
              <g transform="translate(12 -12)">
                <circle r="8.5" fill="var(--ink)" stroke="#fff" stroke-width="2" />
                <text class="mk-count" text-anchor="middle" y="3.2">
                  {m.count}
                </text>
              </g>
            )}
          </g>
        </>
      )}
    </g>
  );
}
