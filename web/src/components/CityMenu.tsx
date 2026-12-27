import { useEffect, useRef, useState } from "preact/hooks";
import { CITY_PRESETS, cityPreset, humanizeCity, normalizeCityId } from "../cities";
import { setCity, toast, useApp } from "../store";
import { cx } from "../utils";
import { Icon } from "./Icon";
import { LiveDot } from "./ui";

export function CityMenu() {
  const { city } = useApp();
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const preset = cityPreset(city);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function choose(id: string): void {
    const normalized = normalizeCityId(id);
    if (!normalized) {
      toast({ text: "Shard ids use 1–32 characters: a–z, 0–9, - or _", tone: "warn" });
      return;
    }
    setCity(normalized);
    setOpen(false);
    setCustom("");
  }

  const isPreset = CITY_PRESETS.some((c) => c.id === city);
  const customEntries = !isPreset ? [city] : [];

  return (
    <div class="city-menu" ref={rootRef}>
      <button
        type="button"
        class={cx("city-trigger", open && "is-open")}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span class="city-trigger-icon">
          <Icon name="map-pin" size={15} />
        </span>
        <span class="city-trigger-text">
          <strong>{preset.label}</strong>
          <small class="mono">shard · {city}</small>
        </span>
        <Icon name="chevron-down" size={14} className="city-trigger-chevron" />
      </button>

      {open && (
        <div class="city-pop" role="dialog" aria-label="Switch city shard">
          <div class="city-pop-head">
            <span class="eyebrow">City shards</span>
            <span class="city-pop-note">One Durable Object per city</span>
          </div>
          <ul class="city-list" role="listbox">
            {customEntries.map((id) => (
              <li key={id}>
                <button type="button" class="city-option is-active" role="option" aria-selected="true" onClick={() => setOpen(false)}>
                  <span class="city-option-flag">{humanizeCity(id).slice(0, 2).toUpperCase()}</span>
                  <span class="city-option-text">
                    <strong>{humanizeCity(id)}</strong>
                    <small class="mono">{id}</small>
                  </span>
                  <Icon name="check" size={15} />
                </button>
              </li>
            ))}
            {CITY_PRESETS.map((option) => {
              const active = option.id === city;
              return (
                <li key={option.id}>
                  <button
                    type="button"
                    class={cx("city-option", active && "is-active")}
                    role="option"
                    aria-selected={active}
                    onClick={() => choose(option.id)}
                  >
                    <span class="city-option-flag">{option.label.slice(0, 2).toUpperCase()}</span>
                    <span class="city-option-text">
                      <strong>{option.label}</strong>
                      <small class="mono">{option.id}</small>
                    </span>
                    {active ? <Icon name="check" size={15} /> : <Icon name="arrow-right" size={14} className="city-option-go" />}
                  </button>
                </li>
              );
            })}
          </ul>
          <form
            class="city-custom"
            onSubmit={(event) => {
              event.preventDefault();
              choose(custom);
            }}
          >
            <label for="city-custom-input" class="eyebrow">
              Open another shard
            </label>
            <div class="city-custom-row">
              <input
                id="city-custom-input"
                class="input input-sm mono"
                placeholder="e.g. jaipur-2"
                value={custom}
                maxLength={32}
                onInput={(event) => setCustom((event.currentTarget as HTMLInputElement).value)}
              />
              <button type="submit" class="btn btn-sm btn-primary" disabled={!normalizeCityId(custom)}>
                Switch
              </button>
            </div>
            <p class="city-custom-hint">
              <LiveDot tone="gray" pulse={false} /> Shards are isolated: separate orders, riders, queues and sockets.
            </p>
          </form>
        </div>
      )}
    </div>
  );
}
