import { useEffect, useState } from "preact/hooks";
import { loginAdmin } from "./api";
import { normalizeCityId } from "./cities";
import type { Actors, CitySummary, DemoRun, Session, View } from "./types";
import { loadValue, removeValue, saveValue } from "./utils";

export const DEMO_ADMIN_EMAIL = "admin@tomato.local";
export const DEMO_ADMIN_PASSWORD = "tomato-admin-demo";

const EMPTY_ACTORS: Actors = { riders: [], restaurants: [], customers: [] };

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  title?: string;
  text: string;
  tone: "info" | "success" | "warn" | "error";
  action?: ToastAction;
}

export type AdminStatus = "idle" | "loading" | "ready" | "error";

export interface AppState {
  view: View;
  city: string;
  adminToken: string | null;
  adminStatus: AdminStatus;
  adminError: string | null;
  loggedOut: boolean;
  actors: Actors;
  session: Session;
  toasts: Toast[];
  demoRun: DemoRun | null;
  citySummary: CitySummary | null;
  paletteOpen: boolean;
  /** One-shot intent: Ops opens the drawer for this order when it arrives. */
  focusOrderId: string | null;
}

let state: AppState = {
  view: "ops",
  city: "default",
  adminToken: null,
  adminStatus: "idle",
  adminError: null,
  loggedOut: false,
  actors: EMPTY_ACTORS,
  session: {},
  toasts: [],
  demoRun: null,
  citySummary: null,
  paletteOpen: false,
  focusOrderId: null,
};

type Listener = () => void;
const listeners = new Set<Listener>();

export function getState(): AppState {
  return state;
}

export function setState(patch: Partial<AppState> | ((current: AppState) => Partial<AppState>)): void {
  const delta = typeof patch === "function" ? patch(state) : patch;
  state = { ...state, ...delta };
  for (const listener of Array.from(listeners)) listener();
}

export function useApp(): AppState {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((n) => n + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  return state;
}

// ---------- Persistence helpers ----------

function sanitizeActors(raw: unknown): Actors {
  const value = (raw ?? {}) as Partial<Actors>;
  const valid = <T,>(list: unknown): T[] =>
    Array.isArray(list)
      ? (list as T[]).filter((item) => {
          const row = item as { id?: unknown; token?: unknown } | null;
          return !!row && typeof row.id === "string" && typeof row.token === "string";
        })
      : [];
  return {
    riders: valid(value.riders),
    restaurants: valid(value.restaurants),
    customers: valid(value.customers),
  };
}

function loadActors(city: string): Actors {
  return sanitizeActors(loadValue(`tomato:actors:${city}`, EMPTY_ACTORS));
}

function loadSession(city: string): Session {
  const raw = loadValue<Session | null>(`tomato:session:${city}`, null);
  return raw && typeof raw === "object" ? raw : {};
}

function persistAdminToken(token: string | null): void {
  if (token) saveValue("tomato:admin", token);
  else removeValue("tomato:admin");
}

function viewFromPath(pathname: string): View {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/track") return "track";
  if (path === "/rider") return "rider";
  if (path === "/lab") return "lab";
  return "ops";
}

// ---------- City & navigation ----------

function applyCity(cityId: string): void {
  const city = normalizeCityId(cityId) || "default";
  saveValue("tomato:city", city);
  setState({
    city,
    actors: loadActors(city),
    session: loadSession(city),
    citySummary: null,
  });
}

export function setCity(cityId: string): void {
  const city = normalizeCityId(cityId) || "default";
  applyCity(city);
  const url = new URL(window.location.href);
  if (city !== "default") url.searchParams.set("city", city);
  else url.searchParams.delete("city");
  url.searchParams.delete("order");
  url.searchParams.delete("token");
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
}

export function navigate(view: View, opts: { city?: string; replace?: boolean } = {}): void {
  if (opts.city) applyCity(opts.city);
  const city = getState().city;
  const path = view === "ops" ? "/" : `/${view}`;
  const target = `${path}${city !== "default" ? `?city=${encodeURIComponent(city)}` : ""}`;
  const current = `${window.location.pathname}${window.location.search}`;
  if (current !== target) {
    if (opts.replace) window.history.replaceState(null, "", target);
    else window.history.pushState(null, "", target);
  }
  setState({ view, paletteOpen: false, focusOrderId: null });
  window.scrollTo({ top: 0 });
  ensureAdminIfNeeded();
}

function syncFromLocation(): void {
  const url = new URL(window.location.href);
  const view = viewFromPath(url.pathname);
  const qCity = url.searchParams.get("city");
  if (qCity !== null) {
    const city = normalizeCityId(qCity) || "default";
    if (city !== state.city) applyCity(city);
  }
  const qOrder = url.searchParams.get("order");
  const qToken = url.searchParams.get("token");
  if (view === "track" && qOrder) {
    setSession({
      trackOrderId: qOrder,
      trackToken: qToken || undefined,
      trackSource: qToken ? "shared" : "console",
    });
    url.searchParams.delete("order");
    url.searchParams.delete("token");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }
  setState({ view, paletteOpen: false, focusOrderId: null });
  ensureAdminIfNeeded();
}

export function openTrack(
  orderId: string,
  token?: string,
  source: Session["trackSource"] = "console",
  cityId?: string,
): void {
  if (cityId && normalizeCityId(cityId) && normalizeCityId(cityId) !== getState().city) {
    applyCity(normalizeCityId(cityId));
  }
  setSession({ trackOrderId: orderId, trackToken: token || undefined, trackSource: token ? source : "console" });
  navigate("track");
}

export function openOpsOrder(orderId: string, cityId?: string): void {
  const normalizedCity = cityId ? normalizeCityId(cityId) : "";
  navigate("ops", normalizedCity ? { city: normalizedCity } : {});
  // navigate() clears stale focus intents, so set the new one after switching views.
  setState({ focusOrderId: orderId });
}

export function consumeFocusOrder(): string | null {
  const id = state.focusOrderId;
  if (id !== null) setState({ focusOrderId: null });
  return id;
}

// ---------- Admin auth ----------

let loginInFlight: Promise<string | null> | null = null;

function ensureAdminIfNeeded(): void {
  const s = getState();
  if ((s.view === "ops" || s.view === "lab") && !s.adminToken && !s.loggedOut && !loginInFlight) {
    void ensureAdmin();
  }
}

export async function ensureAdmin(force = false): Promise<string | null> {
  const s = getState();
  if (s.adminToken && !force) return s.adminToken;
  if (loginInFlight) return loginInFlight;
  setState({ adminStatus: "loading", adminError: null });
  loginInFlight = (async () => {
    try {
      const res = await loginAdmin(DEMO_ADMIN_EMAIL, DEMO_ADMIN_PASSWORD, getState().city);
      persistAdminToken(res.token);
      removeValue("tomato:loggedOut");
      setState({ adminToken: res.token, adminStatus: "ready", adminError: null, loggedOut: false });
      return res.token;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Sign in failed";
      setState({ adminStatus: "error", adminError: message });
      return null;
    } finally {
      loginInFlight = null;
    }
  })();
  return loginInFlight;
}

export async function manualLogin(email: string, password: string): Promise<boolean> {
  setState({ adminStatus: "loading", adminError: null });
  try {
    const res = await loginAdmin(email.trim(), password, getState().city);
    persistAdminToken(res.token);
    removeValue("tomato:loggedOut");
    setState({ adminToken: res.token, adminStatus: "ready", adminError: null, loggedOut: false });
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : "Sign in failed";
    setState({ adminStatus: "error", adminError: message });
    return false;
  }
}

export function logoutAdmin(): void {
  persistAdminToken(null);
  saveValue("tomato:loggedOut", true);
  setState({ adminToken: null, adminStatus: "idle", adminError: null, loggedOut: true });
}

export function invalidateAdmin(): void {
  persistAdminToken(null);
  setState({ adminToken: null, adminStatus: "idle", adminError: null });
  if (!getState().loggedOut) void ensureAdmin();
}

// ---------- Actors & session ----------

export function setActors(update: Actors | ((prev: Actors) => Actors)): void {
  const actors = typeof update === "function" ? update(state.actors) : update;
  saveValue(`tomato:actors:${state.city}`, actors);
  setState({ actors });
}

export function addActors(patch: Partial<Actors>): void {
  setActors((prev) => ({
    riders: [...prev.riders, ...(patch.riders ?? [])].slice(-10),
    restaurants: [...prev.restaurants, ...(patch.restaurants ?? [])].slice(-8),
    customers: [...prev.customers, ...(patch.customers ?? [])].slice(-12),
  }));
}

export function setSession(patch: Partial<Session>): void {
  const session: Session = { ...state.session, ...patch, updatedAt: Date.now() };
  saveValue(`tomato:session:${state.city}`, session);
  setState({ session });
}

export function clearActors(): void {
  setActors({ riders: [], restaurants: [], customers: [] });
}

export function setDemoRun(run: DemoRun | null): void {
  setState({ demoRun: run });
}

export function setPaletteOpen(open: boolean): void {
  setState({ paletteOpen: open });
}

// ---------- Toasts ----------

let toastSeq = 1;

export interface ToastInput {
  title?: string;
  text: string;
  tone?: Toast["tone"];
  action?: ToastAction;
  duration?: number;
}

export function toast(input: string | ToastInput): number {
  const options: ToastInput = typeof input === "string" ? { text: input } : input;
  const id = toastSeq++;
  const item: Toast = {
    id,
    title: options.title,
    text: options.text,
    tone: options.tone ?? "info",
    action: options.action,
  };
  setState((s) => ({ toasts: [...s.toasts.slice(-3), item] }));
  window.setTimeout(() => dismissToast(id), options.duration ?? (options.action ? 7000 : 4600));
  return id;
}

export function dismissToast(id: number): void {
  setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

export function toastError(err: unknown, title = "Something went wrong"): void {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "Unexpected error";
  toast({ title, text: message, tone: "error" });
}

// ---------- Boot ----------

export function initApp(): void {
  const url = new URL(window.location.href);
  const view = viewFromPath(url.pathname);
  const queryCity = url.searchParams.get("city");
  const storedCity = loadValue<string>("tomato:city", "default");
  const city = normalizeCityId(queryCity ?? storedCity) || "default";
  let session = loadSession(city);

  const qOrder = url.searchParams.get("order");
  const qToken = url.searchParams.get("token");
  if (view === "track" && qOrder) {
    session = {
      ...session,
      trackOrderId: qOrder,
      trackToken: qToken || undefined,
      trackSource: qToken ? "shared" : "console",
      updatedAt: Date.now(),
    };
    saveValue(`tomato:session:${city}`, session);
    url.searchParams.delete("order");
    url.searchParams.delete("token");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }

  const adminToken = loadValue<string | null>("tomato:admin", null);
  const loggedOut = loadValue<boolean>("tomato:loggedOut", false);
  saveValue("tomato:city", city);

  setState({
    view,
    city,
    adminToken: adminToken || null,
    adminStatus: adminToken ? "ready" : "idle",
    loggedOut,
    actors: loadActors(city),
    session,
  });

  window.addEventListener("popstate", syncFromLocation);
  window.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      if (state.view !== "ops" && state.view !== "lab") return;
      event.preventDefault();
      setState({ paletteOpen: !state.paletteOpen });
    } else if (event.key === "Escape" && state.paletteOpen) {
      setState({ paletteOpen: false });
    }
  });

  ensureAdminIfNeeded();
}
