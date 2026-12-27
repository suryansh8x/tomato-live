import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { CITY_PRESETS } from "../cities";
import { SCENARIOS, isDemoRunning, runScenario } from "../demo";
import { logoutAdmin, navigate, setCity, setPaletteOpen, toast, useApp } from "../store";
import type { DemoKind, View } from "../types";
import { cx } from "../utils";
import { Icon, type IconName } from "./Icon";

interface CmdItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: IconName;
  keywords?: string;
  run: () => void;
}

export function CommandPalette() {
  const { paletteOpen, city, demoRun } = useApp();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (paletteOpen) {
      setQuery("");
      setActive(0);
      window.setTimeout(() => inputRef.current?.focus(), 30);
    }
  }, [paletteOpen]);

  const items = useMemo<CmdItem[]>(() => {
    const go = (view: View) => () => navigate(view);
    const list: CmdItem[] = [
      { id: "nav-ops", group: "Go to", label: "Dispatch console", hint: "Live orders, map, surge", icon: "radar", keywords: "home ops orders map", run: go("ops") },
      { id: "nav-track", group: "Go to", label: "Track an order", hint: "Customer view", icon: "navigation", keywords: "customer tracking eta", run: go("track") },
      { id: "nav-rider", group: "Go to", label: "Rider app", hint: "Offers, shift, deliveries", icon: "bike", keywords: "rider courier offers", run: go("rider") },
      { id: "nav-lab", group: "Go to", label: "Scenario lab", hint: "Actors, composer, reset", icon: "flask", keywords: "tools demo test", run: go("lab") },
      {
        id: "nav-docs",
        group: "Go to",
        label: "API reference",
        hint: "/docs",
        icon: "book",
        keywords: "swagger openapi docs",
        run: () => window.open("/docs", "_blank", "noopener"),
      },
    ];

    for (const scenario of SCENARIOS) {
      list.push({
        id: `run-${scenario.kind}`,
        group: "Run a scenario",
        label: `Run ${scenario.title}`,
        hint: scenario.duration,
        icon: scenario.icon,
        keywords: `demo simulate ${scenario.kind} ${scenario.tagline}`,
        run: () => {
          if (isDemoRunning()) {
            toast({ title: "Scenario already running", text: "Cancel it or wait for it to finish first.", tone: "warn" });
            return;
          }
          void runScenario(scenario.kind as DemoKind);
        },
      });
    }

    for (const preset of CITY_PRESETS) {
      list.push({
        id: `city-${preset.id}`,
        group: "Switch shard",
        label: preset.label,
        hint: `shard · ${preset.id}${preset.id === city ? " · current" : ""}`,
        icon: "map-pin",
        keywords: `city shard ${preset.districts.join(" ")}`,
        run: () => setCity(preset.id),
      });
    }

    list.push({
      id: "session-logout",
      group: "Session",
      label: "Sign out of demo admin",
      hint: "admin@tomato.local",
      icon: "log-out",
      keywords: "logout account",
      run: () => logoutAdmin(),
    });

    return list;
  }, [city]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    const terms = q.split(/\s+/);
    return items.filter((item) => {
      const haystack = `${item.label} ${item.hint ?? ""} ${item.group} ${item.keywords ?? ""}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }, [items, query]);

  useEffect(() => {
    if (active >= filtered.length) setActive(0);
  }, [filtered.length, active]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!paletteOpen) return null;

  function execute(item: CmdItem | undefined): void {
    if (!item) return;
    setPaletteOpen(false);
    item.run();
  }

  const runningKind = demoRun?.status === "running" ? demoRun.kind : null;
  let lastGroup = "";

  return (
    <div class="palette-root" role="dialog" aria-modal="true" aria-label="Command menu">
      <div class="palette-backdrop" onClick={() => setPaletteOpen(false)} />
      <div class="palette">
        <div class="palette-input-row">
          <Icon name="search" size={18} />
          <input
            ref={inputRef}
            class="palette-input"
            placeholder="Jump to a page, run a scenario, switch shard…"
            value={query}
            aria-label="Search commands"
            onInput={(event) => {
              setQuery((event.currentTarget as HTMLInputElement).value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActive((index) => (filtered.length ? (index + 1) % filtered.length : 0));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActive((index) => (filtered.length ? (index - 1 + filtered.length) % filtered.length : 0));
              } else if (event.key === "Enter") {
                event.preventDefault();
                execute(filtered[active]);
              } else if (event.key === "Escape") {
                setPaletteOpen(false);
              }
            }}
          />
          <kbd class="palette-kbd">esc</kbd>
        </div>

        <div class="palette-list" ref={listRef} role="listbox">
          {filtered.length === 0 && (
            <div class="palette-empty">
              <Icon name="search" size={20} />
              <p>No commands match “{query}”.</p>
            </div>
          )}
          {filtered.map((item, index) => {
            const showGroup = item.group !== lastGroup;
            lastGroup = item.group;
            const busy = item.id.startsWith("run-") && runningKind === item.id.slice(4);
            return (
              <div key={item.id}>
                {showGroup && <div class="palette-group">{item.group}</div>}
                <button
                  type="button"
                  data-index={index}
                  role="option"
                  aria-selected={index === active}
                  class={cx("palette-item", index === active && "is-active", busy && "is-busy")}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => execute(item)}
                >
                  <span class="palette-item-icon">
                    <Icon name={item.icon} size={17} />
                  </span>
                  <span class="palette-item-label">{item.label}</span>
                  {busy && <span class="palette-busy">running</span>}
                  {item.hint && <span class="palette-item-hint">{item.hint}</span>}
                  <Icon name="chevron-right" size={14} className="palette-item-go" />
                </button>
              </div>
            );
          })}
        </div>

        <div class="palette-foot">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> navigate
          </span>
          <span>
            <kbd>↵</kbd> select
          </span>
          <span>
            <kbd>esc</kbd> close
          </span>
        </div>
      </div>
    </div>
  );
}
