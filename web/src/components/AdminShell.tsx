import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { fetchCitySummary } from "../api";
import { cityPreset } from "../cities";
import {
  DEMO_ADMIN_EMAIL,
  DEMO_ADMIN_PASSWORD,
  ensureAdmin,
  logoutAdmin,
  manualLogin,
  navigate,
  setPaletteOpen,
  setState,
  useApp,
} from "../store";
import type { View } from "../types";
import { cx } from "../utils";
import { CityMenu } from "./CityMenu";
import { CommandPalette } from "./CommandPalette";
import { Icon, Logo, TomatoMark, type IconName } from "./Icon";
import { RunDock } from "./RunConsole";
import { Avatar, LiveDot, Spinner } from "./ui";
import { Toasts } from "./ui";

const PRIMARY_NAV: Array<{ view: View; label: string; icon: IconName; hint: string }> = [
  { view: "ops", label: "Dispatch", icon: "radar", hint: "Live orders, map & surge" },
  { view: "lab", label: "Scenario lab", icon: "flask", hint: "Scripted runs & tools" },
];

const SURFACE_NAV: Array<{ view: View; label: string; icon: IconName; hint: string }> = [
  { view: "track", label: "Track an order", icon: "navigation", hint: "Customer tracking page" },
  { view: "rider", label: "Rider app", icon: "bike", hint: "Offers & deliveries" },
];

function pageTitle(view: View): string {
  if (view === "lab") return "Scenario lab";
  return "Dispatch";
}

export function AdminShell({ children }: { children: ComponentChildren }) {
  const state = useApp();
  const { view, city, adminToken, citySummary } = state;
  const preset = cityPreset(city);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      if (document.hidden) return;
      try {
        const summary = await fetchCitySummary(city);
        if (!cancelled) setState({ citySummary: summary });
      } catch {
        /* summary is decorative; keep the last value */
      }
    };
    setState({ citySummary: null });
    void load();
    const timer = window.setInterval(load, 8000);
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [city]);

  const active = citySummary?.orders.active;
  const online = citySummary?.riders.online;

  return (
    <div class="shell">
      <aside class="sidebar">
        <div class="sidebar-top">
          <button type="button" class="brand-btn" onClick={() => navigate("ops")} aria-label="Tomato Live — dispatch console">
            <Logo />
          </button>
          <p class="brand-sub">Order dispatch & live tracking</p>
        </div>

        <nav class="side-nav" aria-label="Console navigation">
          <span class="nav-label">Console</span>
          {PRIMARY_NAV.map((item) => (
            <button
              key={item.view}
              type="button"
              class={cx("nav-item", view === item.view && "is-active")}
              onClick={() => navigate(item.view)}
            >
              <Icon name={item.icon} size={18} />
              <span class="nav-item-text">
                <strong>{item.label}</strong>
                <small>{item.hint}</small>
              </span>
              {item.view === "ops" && active !== undefined && (
                <span class="nav-count">{active}</span>
              )}
            </button>
          ))}

          <span class="nav-label">Surfaces</span>
          {SURFACE_NAV.map((item) => (
            <button key={item.view} type="button" class="nav-item" onClick={() => navigate(item.view)}>
              <Icon name={item.icon} size={18} />
              <span class="nav-item-text">
                <strong>{item.label}</strong>
                <small>{item.hint}</small>
              </span>
              <Icon name="arrow-up-right" size={14} className="nav-item-go" />
            </button>
          ))}
          <a class="nav-item" href="/docs" target="_blank" rel="noreferrer">
            <Icon name="book" size={18} />
            <span class="nav-item-text">
              <strong>API reference</strong>
              <small>Swagger UI · OpenAPI 3</small>
            </span>
            <Icon name="external" size={14} className="nav-item-go" />
          </a>
        </nav>

        <div class="sidebar-foot">
          <button type="button" class="shard-card" onClick={() => navigate("lab")} title="Open shard tools in the lab">
            <span class="shard-head">
              <span class="eyebrow">Active shard</span>
              <LiveDot tone={citySummary ? "basil" : "gray"} pulse={Boolean(citySummary)} />
            </span>
            <strong class="shard-name">{preset.label}</strong>
            <code class="shard-code">DO · {city}</code>
            <span class="shard-stats">
              <span>
                <b class="mono">{active ?? "—"}</b>
                <small>in flight</small>
              </span>
              <span>
                <b class="mono">{online ?? "—"}</b>
                <small>riders online</small>
              </span>
            </span>
          </button>
          {adminToken && (
            <button type="button" class="user-row" onClick={() => logoutAdmin()} title="Sign out of the demo admin">
              <Avatar name="Tomato Admin" size={34} tone="ink" />
              <span class="user-row-text">
                <strong>Tomato Admin</strong>
                <small>admin@tomato.local</small>
              </span>
              <Icon name="log-out" size={16} />
            </button>
          )}
        </div>
      </aside>

      <div class="shell-main">
        <header class="topbar">
          <div class="topbar-left">
            <button type="button" class="topbar-mobile-logo" onClick={() => navigate("ops")} aria-label="Tomato Live home">
              <Logo compact />
            </button>
            <span class="topbar-crumb">
              Console
              <Icon name="chevron-right" size={12} />
              <strong>{pageTitle(view)}</strong>
            </span>
          </div>
          <div class="topbar-right">
            <CityMenu />
            <span class="live-pill" title="Shard summary refreshes every 8 seconds">
              <LiveDot tone={citySummary ? "basil" : "gray"} pulse={Boolean(citySummary)} />
              <span class="live-pill-text">
                <strong>Live</strong>
                {citySummary && (
                  <small>
                    {citySummary.orders.active} active · {citySummary.riders.online} online
                  </small>
                )}
              </span>
            </span>
            <button type="button" class="cmdk-btn" onClick={() => setPaletteOpen(true)} aria-label="Open command menu">
              <Icon name="search" size={15} />
              <span>Jump to…</span>
              <kbd>⌘K</kbd>
            </button>
            {adminToken && (
              <span class="admin-chip" title="Signed in as demo admin">
                <Avatar name="Tomato Admin" size={30} tone="ink" />
                <span class="admin-chip-text">
                  <strong>Admin</strong>
                  <small>demo session</small>
                </span>
              </span>
            )}
          </div>
        </header>

        <main class={cx("content", `content-${view}`)}>
          {adminToken ? children : <LoginGate />}
        </main>
      </div>

      <nav class="mobile-nav" aria-label="Mobile navigation">
        <button type="button" class={cx("mobile-nav-item", view === "ops" && "is-active")} onClick={() => navigate("ops")}>
          <Icon name="radar" size={19} />
          <span>Dispatch</span>
        </button>
        <button type="button" class="mobile-nav-item" onClick={() => navigate("track")}>
          <Icon name="navigation" size={19} />
          <span>Track</span>
        </button>
        <button type="button" class="mobile-nav-item" onClick={() => navigate("rider")}>
          <Icon name="bike" size={19} />
          <span>Rider</span>
        </button>
        <button type="button" class={cx("mobile-nav-item", view === "lab" && "is-active")} onClick={() => navigate("lab")}>
          <Icon name="flask" size={19} />
          <span>Lab</span>
        </button>
        <a class="mobile-nav-item" href="/docs" target="_blank" rel="noreferrer">
          <Icon name="book" size={19} />
          <span>Docs</span>
        </a>
      </nav>

      {view !== "lab" && <RunDock />}
      <CommandPalette />
      <Toasts />
    </div>
  );
}

function LoginGate() {
  const { adminStatus, adminError } = useApp();
  const [email, setEmail] = useState(DEMO_ADMIN_EMAIL);
  const [password, setPassword] = useState(DEMO_ADMIN_PASSWORD);
  const [busy, setBusy] = useState(false);
  const loading = busy || adminStatus === "loading";

  async function submit(event: Event): Promise<void> {
    event.preventDefault();
    if (loading) return;
    setBusy(true);
    await manualLogin(email, password);
    setBusy(false);
  }

  return (
    <div class="login-wrap">
      <div class="login-card">
        <span class="login-mark">
          <TomatoMark size={40} />
        </span>
        <p class="eyebrow">Dispatch console</p>
        <h1 class="display login-title">
          Sign in to <em>run the city.</em>
        </h1>
        <p class="login-sub">
          The demo admin can inspect every order, switch shards, reset data and run scenarios. Credentials are prefilled.
        </p>

        {adminError && !busy && (
          <div class="login-error" role="alert">
            <Icon name="alert-circle" size={16} />
            <div>
              <strong>{/quota|unavailable/i.test(adminError) ? "The demo shard is temporarily unavailable" : "Automatic demo sign-in failed"}</strong>
              <span>{adminError}</span>
            </div>
          </div>
        )}

        <form class="login-form" onSubmit={(event) => void submit(event)}>
          <label class="field">
            <span class="eyebrow">Email</span>
            <input
              class="input"
              type="email"
              autoComplete="username"
              value={email}
              onInput={(event) => setEmail((event.currentTarget as HTMLInputElement).value)}
              required
            />
          </label>
          <label class="field">
            <span class="eyebrow">Password</span>
            <input
              class="input"
              type="password"
              autoComplete="current-password"
              value={password}
              onInput={(event) => setPassword((event.currentTarget as HTMLInputElement).value)}
              required
            />
          </label>
          <button type="submit" class="btn btn-primary btn-lg login-submit" disabled={loading}>
            {loading ? <Spinner size={17} /> : <Icon name="arrow-right" size={17} />}
            {loading ? "Signing in…" : "Enter console"}
          </button>
        </form>

        <div class="login-foot">
          <span>
            <Icon name="shield" size={13} /> JWT session · 24h
          </span>
          <button
            type="button"
            class="link-btn"
            disabled={loading}
            onClick={() => {
              if (adminStatus !== "loading") void ensureAdmin();
            }}
          >
            Retry demo sign-in
          </button>
        </div>
        {loading && (
          <div class="login-progress">
            <Spinner size={14} /> Contacting shard and issuing an admin token…
          </div>
        )}
      </div>
      <div class="login-side" aria-hidden="true">
        <div class="login-side-art">
          <div class="login-art-row">
            <span class="login-chipline">
              <LiveDot /> Live shard
            </span>
            <span class="login-art-label mono">TOMATO · DISPATCH</span>
          </div>
          <div class="login-art-route">
            <span class="art-dot art-dot-a" />
            <span class="art-line" />
            <span class="art-bike">
              <Icon name="bike" size={17} />
            </span>
            <span class="art-line art-line-2" />
            <span class="art-dot art-dot-b" />
          </div>
          <div class="login-art-cards">
            <span class="art-card">
              <small>Queue</small>
              <strong>Priority by payout</strong>
            </span>
            <span class="art-card">
              <small>Tracking</small>
              <strong>SSE + WebSocket</strong>
            </span>
          </div>
          <p class="login-art-quote">
            “The city, <em>in motion.</em>”
          </p>
        </div>
      </div>
    </div>
  );
}
