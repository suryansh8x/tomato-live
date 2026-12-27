import { navigate } from "../store";
import { cx } from "../utils";
import { Icon, Logo } from "./Icon";

export function SurfaceHeader({ tag, view }: { tag: string; view: "track" | "rider" }) {
  return (
    <header class="surface-header">
      <div class="surface-header-inner">
        <div class="surface-header-left">
          <button type="button" class="brand-btn" onClick={() => navigate("ops")} aria-label="Tomato Live home">
            <Logo />
          </button>
          <span class="surface-tag">{tag}</span>
        </div>
        <nav class="surface-nav" aria-label="Surfaces">
          <button
            type="button"
            class={cx("surface-link", view === "track" && "is-active")}
            onClick={() => navigate("track")}
          >
            Track
          </button>
          <button
            type="button"
            class={cx("surface-link", view === "rider" && "is-active")}
            onClick={() => navigate("rider")}
          >
            Rider
          </button>
          <a class="surface-link surface-link-docs" href="/docs" target="_blank" rel="noreferrer">
            API
          </a>
          <button type="button" class="btn btn-ink btn-sm surface-console" onClick={() => navigate("ops")}>
            <Icon name="radar" size={14} />
            <span>Dispatch console</span>
          </button>
        </nav>
      </div>
    </header>
  );
}
