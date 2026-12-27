import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ApiError, fetchDelays, fetchOrder, fetchOrders, fetchStats, fetchSurge, friendlyError, serverNow } from "../api";
import { OpsMapLegend, buildOpsMapModel } from "../components/opsmap";
import { OrderDrawer } from "../components/OrderDrawer";
import { Icon } from "../components/Icon";
import { MapView } from "../components/MapView";
import { LiveDot, MiniBars, Spinner, StatusBadge, statusLabel } from "../components/ui";
import { cityPreset } from "../cities";
import { isDemoRunning, runScenario, SCENARIOS } from "../demo";
import { useNow } from "../hooks";
import { consumeFocusOrder, invalidateAdmin, openTrack, useApp } from "../store";
import type { DelayRow, DelaysResponse, DispatchStats, Order, OrderStatus, SurgeResponse } from "../types";
import {
  cx,
  etaText,
  formatKm,
  greeting,
  money,
  plural,
  reasonLabel,
  relativeTime,
  remainingEta,
  round2,
  shortId,
} from "../utils";

const ACTIVE_STATUSES: OrderStatus[] = ["PLACED", "ACCEPTED", "READY", "PICKED_UP"];
const FILTERS: Array<{ key: "ALL" | OrderStatus; label: string }> = [
  { key: "ALL", label: "All" },
  { key: "PLACED", label: "Placed" },
  { key: "ACCEPTED", label: "Accepted" },
  { key: "READY", label: "Ready" },
  { key: "PICKED_UP", label: "Picked up" },
  { key: "DELIVERED", label: "Delivered" },
  { key: "CANCELLED", label: "Cancelled" },
];

interface Quote {
  total: number;
  fee: number;
  total_with_surge: number;
  base_rider_payout: number;
  rider_payout: number;
  surge_bonus: number;
}

function localQuote(base: SurgeResponse | null, total: number): Quote {
  const multiplier = Math.max(1, base?.multiplier ?? 1);
  const basePayout = round2(Math.max(2, Math.max(0, total) * 0.2));
  const payout = round2(basePayout * multiplier);
  const fee = round2(Math.max(0, total) * (multiplier - 1));
  return {
    total,
    fee,
    total_with_surge: round2(total + fee),
    base_rider_payout: basePayout,
    rider_payout: payout,
    surge_bonus: round2(payout - basePayout),
  };
}

export function OpsView() {
  const app = useApp();
  const { city, adminToken: token, demoRun, focusOrderId } = app;
  const preset = useMemo(() => cityPreset(city), [city]);

  const [orders, setOrders] = useState<Order[]>([]);
  const [stats, setStats] = useState<DispatchStats | null>(null);
  const [surge, setSurge] = useState<SurgeResponse | null>(null);
  const [delays, setDelays] = useState<DelaysResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [filter, setFilter] = useState<"ALL" | OrderStatus>("ALL");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeHistory, setActiveHistory] = useState<number[]>([]);
  const [onlineHistory, setOnlineHistory] = useState<number[]>([]);
  const [quoteInput, setQuoteInput] = useState("30");
  const [quote, setQuote] = useState<SurgeResponse | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  const ordersRef = useRef<Order[]>([]);
  ordersRef.current = orders;
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const tokenRef = useRef<string | null>(token);
  tokenRef.current = token;

  const now = useNow(1000);

  // ----- Data loading: core every 4s, surge every 7s, delays every 9s (drawer SSE stays push-based) -----
  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    let coreTimer = 0;
    let surgeTimer = 0;
    let delayTimer = 0;
    const center = cityPreset(city).center;

    setLoading(true);
    setError(null);
    setOrders([]);
    setStats(null);
    setSurge(null);
    setDelays(null);
    setQuote(null);
    setSelectedId(null);
    setSelectedOrder(null);
    setDrawerOpen(false);
    setActiveHistory([]);
    setOnlineHistory([]);
    setLastUpdated(null);
    setFilter("ALL");
    setQuery("");
    selectedIdRef.current = null;

    const loadCore = async () => {
      if (document.hidden) return;
      try {
        const [ordersRes, statsRes] = await Promise.all([
          fetchOrders(city, token, { limit: 100 }),
          fetchStats(city, token),
        ]);
        if (cancelled) return;
        setOrders(ordersRes.orders);
        setStats(statsRes);
        setError(null);
        setLastUpdated(serverNow());
        setLoading(false);
        const by = statsRes.orders.by_status;
        const active = (by.ACCEPTED ?? 0) + (by.READY ?? 0) + (by.PICKED_UP ?? 0);
        setActiveHistory((prev) => [...prev.slice(-15), active]);
        setOnlineHistory((prev) => [...prev.slice(-15), statsRes.riders.online]);
        const sid = selectedIdRef.current;
        if (sid) {
          const fresh = ordersRes.orders.find((o) => o.id === sid);
          if (fresh) {
            setSelectedOrder((prev) => {
              if (!prev || prev.id !== sid) return fresh;
              const prevAt = prev.updated_at ? Date.parse(prev.updated_at) : 0;
              const freshAt = fresh.updated_at ? Date.parse(fresh.updated_at) : 0;
              return freshAt >= prevAt ? fresh : prev;
            });
          }
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          invalidateAdmin();
          return;
        }
        setError(friendlyError(err));
        setLoading(false);
      }
    };

    const loadSurge = async () => {
      if (document.hidden) return;
      try {
        const res = await fetchSurge(city, { lat: center.lat, lng: center.lng });
        if (!cancelled) setSurge(res);
      } catch {
        /* keep the last reading */
      }
    };

    const loadDelays = async () => {
      if (document.hidden) return;
      try {
        const res = await fetchDelays(city, token, { limit: 100 });
        if (!cancelled) setDelays(res);
      } catch {
        /* keep the last reading */
      }
    };

    void loadCore();
    void loadSurge();
    void loadDelays();
    coreTimer = window.setInterval(loadCore, 4000);
    surgeTimer = window.setInterval(loadSurge, 7000);
    delayTimer = window.setInterval(loadDelays, 9000);
    const onVisible = () => {
      if (!document.hidden) {
        void loadCore();
        void loadSurge();
        void loadDelays();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(coreTimer);
      window.clearInterval(surgeTimer);
      window.clearInterval(delayTimer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [city, token, retryTick]);

  // ----- Debounced surge quote for the calculator -----
  useEffect(() => {
    const total = Number(quoteInput);
    if (!Number.isFinite(total) || total < 0 || total > 100000) return;
    const center = preset.center;
    const handle = window.setTimeout(async () => {
      try {
        const res = await fetchSurge(city, { lat: center.lat, lng: center.lng, total });
        setQuote(res);
      } catch {
        /* fall back to the local calculation */
      }
    }, 380);
    return () => window.clearTimeout(handle);
  }, [city, quoteInput, surge?.multiplier, surge?.demand_orders, surge?.supply_slots, surge?.computed_at]);

  function openOrder(id: string): void {
    selectedIdRef.current = id;
    setSelectedId(id);
    setDrawerOpen(true);
    const local = ordersRef.current.find((o) => o.id === id);
    if (local) setSelectedOrder(local);
    const activeToken = tokenRef.current;
    if (activeToken) {
      fetchOrder(city, activeToken, id)
        .then((fresh) => {
          if (selectedIdRef.current !== id) return;
          setSelectedOrder((prev) => {
            if (!prev || prev.id !== id) return fresh;
            const prevAt = prev.updated_at ? Date.parse(prev.updated_at) : 0;
            const freshAt = fresh.updated_at ? Date.parse(fresh.updated_at) : 0;
            return freshAt >= prevAt ? fresh : prev;
          });
        })
        .catch(() => {
          /* the list copy (if any) is still shown */
        });
    }
  }

  // One-shot requests: "Open in console" from the Lab / Run console.
  useEffect(() => {
    if (!focusOrderId || !token) return;
    const id = consumeFocusOrder();
    if (id) openOrder(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusOrderId, token]);

  // Auto-focus the order produced by a scenario running in this shard.
  const runOrderId = demoRun && demoRun.city === city ? demoRun.result?.orderId ?? null : null;
  const autoOpenedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!runOrderId || !token) return;
    const key = `${demoRun?.id}:${runOrderId}`;
    if (autoOpenedRef.current === key) return;
    autoOpenedRef.current = key;
    openOrder(runOrderId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runOrderId, token, demoRun?.id]);

  function handleOrderUpdate(updated: Order): void {
    setOrders((prev) => {
      if (prev.some((o) => o.id === updated.id)) return prev.map((o) => (o.id === updated.id ? updated : o));
      return [updated, ...prev];
    });
    setSelectedOrder((prev) => (prev && prev.id === updated.id ? updated : prev));
  }

  function closeDrawer(): void {
    setDrawerOpen(false);
    setSelectedId(null);
    selectedIdRef.current = null;
  }

  // ----- Derived numbers -----
  const byStatus = useMemo(() => {
    if (stats?.orders.by_status) return stats.orders.by_status;
    const counts: Record<string, number> = {};
    for (const order of orders) counts[order.status] = (counts[order.status] ?? 0) + 1;
    return counts;
  }, [stats, orders]);

  const liveOrders = useMemo(() => orders.filter((o) => ACTIVE_STATUSES.includes(o.status)), [orders]);
  const activeCount = (byStatus.ACCEPTED ?? 0) + (byStatus.READY ?? 0) + (byStatus.PICKED_UP ?? 0);
  const readyWaiting = useMemo(() => orders.filter((o) => o.status === "READY" && !o.rider_id).length, [orders]);
  const onlineRiders = stats?.riders.online ?? 0;
  const totalRiders = stats?.riders.total ?? 0;
  const deliveredCount = byStatus.DELIVERED ?? 0;
  const withEta = liveOrders.filter((o) => typeof o.eta_seconds === "number" && (o.eta_seconds ?? 0) > 0 && o.status !== "PLACED");
  const avgEtaSec = withEta.length ? withEta.reduce((sum, o) => sum + (o.eta_seconds ?? 0), 0) / withEta.length : null;
  const lateCount = delays?.summary?.late ?? 0;
  const atRiskCount = delays?.summary?.at_risk ?? 0;
  const flaggedCount = delays?.flagged_orders ?? 0;
  const flaggedRows = useMemo(() => (delays?.delays ?? []).filter((d) => d.is_late || d.at_risk).slice(0, 4), [delays]);

  const countsByFilter = useMemo(() => {
    const counts: Record<string, number> = { ALL: orders.length };
    for (const order of orders) counts[order.status] = (counts[order.status] ?? 0) + 1;
    return counts;
  }, [orders]);

  const filteredOrders = useMemo(() => {
    const q = query.trim().toLowerCase();
    return orders.filter((order) => {
      if (filter !== "ALL" && order.status !== filter) return false;
      if (!q) return true;
      const haystack = [
        order.id,
        `${shortId(order.id, 8)}`,
        order.restaurant?.name,
        order.restaurant_id,
        order.rider?.name,
        order.rider_id,
        order.customer_id,
        order.batch_id,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [orders, filter, query]);

  const mapModel = useMemo(
    () => buildOpsMapModel(orders, drawerOpen ? selectedOrder : null, openOrder),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [orders, drawerOpen, selectedOrder?.id, selectedOrder?.updated_at],
  );

  const runningHere = demoRun?.status === "running";
  const surgeMultiplier = surge?.multiplier ?? 1;
  const quoteTotal = Number(quoteInput);
  const displayQuote: Quote | null =
    Number.isFinite(quoteTotal) && quoteTotal >= 0
      ? quote && quote.total === quoteTotal
        ? {
            total: quote.total ?? quoteTotal,
            fee: quote.fee ?? 0,
            total_with_surge: quote.total_with_surge ?? quoteTotal,
            base_rider_payout: quote.base_rider_payout ?? 0,
            rider_payout: quote.rider_payout ?? 0,
            surge_bonus: quote.surge_bonus ?? 0,
          }
        : localQuote(surge, quoteTotal)
      : null;

  return (
    <div class="page ops-page">
      <header class="page-head">
        <div class="page-head-text">
          <p class="eyebrow">
            {greeting()}, dispatcher · {preset.label}
          </p>
          <h1 class="display">
            The city, <em>in motion.</em>
          </h1>
          <p class="lede">
            Every order, rider and surge decision in shard <code class="code">{city}</code> — streamed live from the dispatch engine.
          </p>
        </div>
        <div class="page-head-actions">
          {SCENARIOS.map((scenario) => {
            const activeRun = demoRun?.status === "running" && demoRun.kind === scenario.kind;
            return (
              <button
                key={scenario.kind}
                type="button"
                class={cx("btn btn-surface scenario-btn", activeRun && "is-running")}
                disabled={runningHere}
                onClick={() => void runScenario(scenario.kind)}
                title={scenario.blurb}
              >
                {activeRun ? <Spinner size={15} /> : <Icon name={scenario.icon} size={16} />}
                <span>{scenario.title}</span>
              </button>
            );
          })}
        </div>
      </header>

      {runningHere && demoRun && demoRun.city === city && (
        <div class="run-strip">
          <span class="run-strip-icon">
            <Spinner size={16} />
          </span>
          <div class="run-strip-text">
            <strong>{demoRun.title} is running</strong>
            <small>
              Step {demoRun.stepIndex + 1} of {demoRun.steps.length} · {demoRun.steps[demoRun.stepIndex]}
            </small>
          </div>
          <div class="run-strip-progress" aria-hidden="true">
            <i style={{ width: `${Math.round(((demoRun.stepIndex + 1) / demoRun.steps.length) * 100)}%` }} />
          </div>
          <span class="run-strip-elapsed mono">{((Date.now() - demoRun.startedAt) / 1000).toFixed(0)}s</span>
        </div>
      )}

      {error && (
        <div class="error-strip" role="alert">
          <Icon name="alert-circle" size={17} />
          <span>{error}</span>
          <button type="button" class="btn btn-ghost btn-sm" onClick={() => setRetryTick((n) => n + 1)}>
            <Icon name="refresh" size={14} />
            Retry
          </button>
        </div>
      )}

      <section class="kpi-row" aria-label="Key metrics">
        <KpiCard
          label="In flight"
          value={activeCount}
          sub={`${byStatus.PLACED ?? 0} placed · ${byStatus.READY ?? 0} ready · ${byStatus.PICKED_UP ?? 0} riding`}
          icon="activity"
          tone="tomato"
          history={activeHistory}
        />
        <KpiCard
          label="Ready waiting"
          value={readyWaiting}
          sub={readyWaiting > 0 ? "waiting on rider offers" : "nothing waiting"}
          icon="package"
          tone="amber"
          alert={readyWaiting > 0}
        />
        <KpiCard
          label="Riders online"
          value={onlineRiders}
          sub={`of ${totalRiders} registered in shard`}
          icon="bike"
          tone="basil"
          history={onlineHistory}
        />
        <KpiCard
          label="Avg ETA in flight"
          value={avgEtaSec !== null ? `${Math.max(1, Math.round(avgEtaSec / 60))} min` : "—"}
          sub={withEta.length > 0 ? `across ${plural(withEta.length, "active order")}` : "no active ETAs yet"}
          icon="timer"
          tone="violet"
        />
        <KpiCard
          label="Delivered"
          value={deliveredCount}
          sub={flaggedCount > 0 ? `${flaggedCount} flagged by delay AI` : "no delays flagged"}
          icon="check-circle"
          tone={flaggedCount > 0 ? "amber" : "basil"}
        />
      </section>

      <div class="ops-grid">
        <div class="ops-main">
          <section class="card map-card">
            <MapView
              cityId={city}
              markers={mapModel.markers}
              routes={mapModel.routes}
              height={486}
              autoFitKey={orders.length > 0 ? "populated" : "empty"}
              ariaLabel={`Live dispatch map for ${preset.label}`}
              hud={
                <div class="map-hud-row">
                  <span class="hud-pill">
                    <LiveDot tone={loading ? "gray" : "basil"} pulse={!loading} />
                    Live map
                  </span>
                  <span class="hud-text">
                    {preset.label} · {liveOrders.length} in flight · {onlineRiders} rider{onlineRiders === 1 ? "" : "s"} online
                  </span>
                </div>
              }
              legend={<OpsMapLegend />}
              overlay={
                loading ? (
                  <div class="map-empty card-float">
                    <Spinner size={20} />
                    <div>
                      <strong>Syncing shard {city}…</strong>
                      <p>Loading orders, riders and live positions.</p>
                    </div>
                  </div>
                ) : orders.length === 0 ? (
                  <div class="map-empty card-float">
                    <span class="map-empty-mark">
                      <Icon name="radar" size={22} />
                    </span>
                    <strong>The city is quiet.</strong>
                    <p>
                      No orders in this shard yet. Run the order journey to seed a customer, kitchen and rider — then watch dispatch
                      hand it off in real time.
                    </p>
                    <div class="map-empty-actions">
                      <button type="button" class="btn btn-primary btn-sm" onClick={() => void runScenario("journey")}>
                        <Icon name="play" size={13} />
                        Run order journey
                      </button>
                      <a class="btn btn-ghost btn-sm" href="/lab">
                        Open scenario lab
                        <Icon name="arrow-right" size={13} />
                      </a>
                    </div>
                  </div>
                ) : null
              }
            />
          </section>

          <section class="card orders-card">
            <div class="orders-head">
              <div>
                <h2 class="card-title">Orders</h2>
                <p class="card-sub">Newest first · refreshes every 4s · click a row for live tracking</p>
              </div>
              <div class="orders-tools">
                <div class="search-field">
                  <Icon name="search" size={15} />
                  <input
                    type="search"
                    placeholder="Search order, kitchen, rider…"
                    aria-label="Search orders"
                    value={query}
                    onInput={(event) => setQuery((event.currentTarget as HTMLInputElement).value)}
                  />
                  {query && (
                    <button type="button" class="search-clear" aria-label="Clear search" onClick={() => setQuery("")}>
                      <Icon name="x" size={13} />
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div class="tabs" role="tablist" aria-label="Filter orders by status">
              {FILTERS.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={filter === tab.key}
                  class={cx("tab", filter === tab.key && "is-active")}
                  onClick={() => setFilter(tab.key)}
                >
                  {tab.label}
                  <span class="tab-count">{countsByFilter[tab.key] ?? 0}</span>
                </button>
              ))}
            </div>

            {loading ? (
              <div class="table-skeleton" aria-hidden="true">
                {[0, 1, 2, 3, 4].map((n) => (
                  <div key={n} class="skeleton-row">
                    <i />
                    <i />
                    <i />
                    <i />
                  </div>
                ))}
              </div>
            ) : filteredOrders.length === 0 ? (
              <div class="orders-empty">
                <span class="orders-empty-icon">
                  <Icon name={orders.length === 0 ? "receipt" : "search"} size={20} />
                </span>
                <strong>{orders.length === 0 ? "No orders in this shard yet" : "No orders match this view"}</strong>
                <p>
                  {orders.length === 0
                    ? "Run a scenario to create real orders through the API, or use the Lab to seed actors and place one yourself."
                    : "Try a different status tab or clear the search."}
                </p>
                {orders.length === 0 ? (
                  <button type="button" class="btn btn-primary btn-sm" onClick={() => void runScenario("journey")}>
                    <Icon name="play" size={13} />
                    Run order journey
                  </button>
                ) : (
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    onClick={() => {
                      setFilter("ALL");
                      setQuery("");
                    }}
                  >
                    Clear filters
                  </button>
                )}
              </div>
            ) : (
              <div class="table-wrap">
                <table class="orders-table">
                  <thead>
                    <tr>
                      <th>Order</th>
                      <th>Status</th>
                      <th>Route</th>
                      <th>Rider</th>
                      <th class="num">Total</th>
                      <th class="num">ETA</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredOrders.map((order) => (
                      <tr
                        key={order.id}
                        class={cx(selectedId === order.id && "is-selected")}
                        tabIndex={0}
                        onClick={() => openOrder(order.id)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            openOrder(order.id);
                          }
                        }}
                      >
                        <td>
                          <div class="cell-order">
                            <strong class="mono">{shortId(order.id)}</strong>
                            <small>{relativeTime(order.created_at, now)}</small>
                          </div>
                        </td>
                        <td>
                          <div class="cell-status">
                            <StatusBadge status={order.status} size="sm" />
                            {order.status === "PLACED" && !(order.paid || order.payment_status === "SUCCEEDED") && (
                              <small class="cell-note">unpaid</small>
                            )}
                            {order.batch_size && order.batch_size > 1 && (
                              <small class="cell-note cell-note-violet">batch {order.route_sequence}/{order.batch_size}</small>
                            )}
                          </div>
                        </td>
                        <td>
                          <div class="cell-route">
                            <span class="route-from">{order.restaurant?.name || `Kitchen ${shortId(order.restaurant_id)}`}</span>
                            <Icon name="arrow-right" size={12} />
                            <span class="route-to">Customer {shortId(order.customer_id)}</span>
                          </div>
                        </td>
                        <td>
                          {order.rider_id ? (
                            <div class="cell-rider">
                              <span class="rider-dot" />
                              <span class="rider-name">{order.rider?.name || `Rider ${shortId(order.rider_id)}`}</span>
                            </div>
                          ) : (
                            <span class="muted">Unassigned</span>
                          )}
                        </td>
                        <td class="num">
                          <div class="cell-total">
                            <span class="mono">{money(order.total, order.currency)}</span>
                            {(order.surge_multiplier ?? 1) > 1.01 && (
                              <small class="surge-txt">
                                {order.surge_multiplier}× · +{money(order.surge_fee ?? 0, order.currency)}
                              </small>
                            )}
                          </div>
                        </td>
                        <td class="num">
                          <EtaCell order={order} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <footer class="orders-foot">
              <span>
                Showing {filteredOrders.length} of {orders.length} in the last 100 · updated {lastUpdated ? relativeTime(lastUpdated, now) : "—"}
              </span>
              <span class="orders-foot-live">
                <LiveDot tone={error ? "amber" : "basil"} pulse={!error} />
                {error ? "Reconnecting" : "Auto-refresh 4s"}
              </span>
            </footer>
          </section>
        </div>

        <aside class="ops-rail">
          <SurgeCard
            surge={surge}
            quoteInput={quoteInput}
            onQuoteInput={setQuoteInput}
            quote={displayQuote}
            quoteTotal={quoteTotal}
            loading={loading}
          />
          <PipelineCard stats={stats} byStatus={byStatus} total={orders.length} />
          <DelaysCard
            delays={delays}
            rows={flaggedRows}
            late={lateCount}
            atRisk={atRiskCount}
            flagged={flaggedCount}
            activeOrders={liveOrders.length}
            onOpen={openOrder}
          />
        </aside>
      </div>

      {drawerOpen && selectedOrder && token && (
        <OrderDrawer
          city={city}
          token={token}
          order={selectedOrder}
          onClose={closeDrawer}
          onOrderUpdate={handleOrderUpdate}
          onOpenTrack={(order) => openTrack(order.id, undefined, "console")}
        />
      )}
    </div>
  );
}

// ---------- KPI card ----------

function KpiCard({
  label,
  value,
  sub,
  icon,
  tone,
  history,
  alert,
}: {
  label: string;
  value: string | number;
  sub: string;
  icon: Parameters<typeof Icon>[0]["name"];
  tone: string;
  history?: number[];
  alert?: boolean;
}) {
  return (
    <article class={cx("kpi", `kpi-${tone}`, alert && "is-alert")}>
      <div class="kpi-top">
        <span class="kpi-label">{label}</span>
        <span class="kpi-icon">
          <Icon name={icon} size={16} />
        </span>
      </div>
      <div class="kpi-mid">
        <strong class="kpi-value mono">{value}</strong>
        {history && history.length > 0 && <MiniBars values={history} tone={tone} />}
      </div>
      <span class="kpi-sub">{sub}</span>
    </article>
  );
}

function EtaCell({ order }: { order: Order }) {
  const now = useNow(1000);
  if (order.status === "DELIVERED") return <span class="eta-cell eta-done">Done</span>;
  if (order.status === "CANCELLED") return <span class="eta-cell eta-muted">—</span>;
  if (order.status === "PLACED") return <span class="eta-cell eta-muted">Starts on accept</span>;
  const seconds = remainingEta(order, now);
  if (seconds === null) return <span class="eta-cell eta-muted">—</span>;
  if (seconds <= 0) return <span class="eta-cell eta-soon">Any moment</span>;
  return (
    <div class="eta-cell">
      <span class="mono">{etaText(seconds)}</span>
      {typeof order.distance_remaining_km === "number" && order.distance_remaining_km > 0 && (
        <small>{formatKm(order.distance_remaining_km)}</small>
      )}
    </div>
  );
}

// ---------- Surge card ----------

function SurgeCard({
  surge,
  quoteInput,
  onQuoteInput,
  quote,
  quoteTotal,
  loading,
}: {
  surge: SurgeResponse | null;
  quoteInput: string;
  onQuoteInput: (value: string) => void;
  quote: Quote | null;
  quoteTotal: number;
  loading: boolean;
}) {
  const multiplier = surge?.multiplier ?? 1;
  const level = (surge?.level ?? "NORMAL").toUpperCase();
  const maxMult = Math.max(1.25, surge?.max_multiplier ?? 3);
  const pct = Math.min(100, Math.max(0, ((multiplier - 1) / (maxMult - 1)) * 100));
  const ticks = [1, 1.25, 1.5, 2, 2.5, 3].filter((value) => value <= maxMult + 0.001);

  return (
    <section class={cx("surge-card", loading && "is-loading")} aria-label="Surge index and quote calculator">
      <div class="surge-glow" aria-hidden="true" />
      <header class="surge-head">
        <span class="eyebrow eyebrow-dark">
          <Icon name="flame" size={13} />
          Surge index
        </span>
        <span class={cx("surge-pill surge-dark", `surge-${level.toLowerCase() === "normal" ? "gray" : level === "elevated" ? "orange" : level === "high" ? "amber" : "red"}`)}>
          {level}
        </span>
      </header>

      <div class="surge-big">
        <span class="surge-num mono">{multiplier.toFixed(multiplier % 1 === 0 ? 1 : 2)}×</span>
        <div class="surge-big-text">
          <strong>{surge ? `${surge.demand_orders} paid order${surge.demand_orders === 1 ? "" : "s"} ÷ ${surge.supply_slots} free slot${surge.supply_slots === 1 ? "" : "s"}` : "Reading demand and supply…"}</strong>
          <small>{surge ? (surge.enabled ? "Surge-aware payout · priority = rider payout" : "Surge disabled on this shard") : "Live from the shard"}</small>
        </div>
      </div>

      <div class="surge-gauge" role="img" aria-label={`Surge multiplier ${multiplier} times`}>
        <div class="surge-track">
          <div class="surge-fill" style={{ width: `${Math.max(2, pct)}%` }} />
          <span class="surge-knob" style={{ left: `${pct}%` }} />
        </div>
        <div class="surge-ticks">
          {ticks.map((tick) => (
            <span key={tick} style={{ left: `${((tick - 1) / (maxMult - 1)) * 100}%` }} class={cx(Math.abs(tick - multiplier) < 0.01 && "is-current")}>
              {tick}×
            </span>
          ))}
        </div>
      </div>

      <dl class="surge-stats">
        <div>
          <dt>Ratio</dt>
          <dd class="mono">{surge ? surge.ratio ?? "∞" : "—"}</dd>
        </div>
        <div>
          <dt>Window</dt>
          <dd class="mono">{surge ? `${Math.round(surge.window_seconds / 60)} min` : "—"}</dd>
        </div>
        <div>
          <dt>Radius</dt>
          <dd class="mono">{surge ? `${surge.radius_km} km` : "—"}</dd>
        </div>
        <div>
          <dt>Zone</dt>
          <dd class="mono">{surge?.zone ?? "—"}</dd>
        </div>
      </dl>

      <div class="surge-quote">
        <div class="surge-quote-head">
          <span class="eyebrow eyebrow-dark">Quote calculator</span>
          <label class="quote-input">
            <span>$</span>
            <input
              class="mono"
              type="number"
              inputMode="decimal"
              min="0"
              step="1"
              value={quoteInput}
              aria-label="Order total for surge quote"
              onInput={(event) => onQuoteInput((event.currentTarget as HTMLInputElement).value)}
            />
          </label>
        </div>
        {quote ? (
          <>
            <div class="quote-row">
              <span>Base rider payout</span>
              <span class="mono">{money(quote.base_rider_payout, "USD")}</span>
            </div>
            <div class="quote-row quote-row-bonus">
              <span>
                Surge bonus <i>({(multiplier).toFixed(multiplier % 1 === 0 ? 1 : 2)}×)</i>
              </span>
              <span class="mono">+{money(quote.surge_bonus, "USD")}</span>
            </div>
            <div class="quote-row quote-row-strong">
              <span>Rider payout</span>
              <span class="mono">{money(quote.rider_payout, "USD")}</span>
            </div>
            <div class="quote-row quote-row-fee">
              <span>Customer surge fee · pays {money(quote.total_with_surge, "USD")}</span>
              <span class="mono">{multiplier > 1 ? `+${money(quote.fee, "USD")}` : "none"}</span>
            </div>
          </>
        ) : (
          <p class="quote-empty">{Number.isFinite(quoteTotal) ? "Enter an order total to preview the split." : "Enter a valid total."}</p>
        )}
      </div>
    </section>
  );
}

// ---------- Pipeline card ----------

function PipelineCard({
  stats,
  byStatus,
  total,
}: {
  stats: DispatchStats | null;
  byStatus: Record<string, number>;
  total: number;
}) {
  const rows: Array<{ key: OrderStatus; tone: string }> = [
    { key: "PLACED", tone: "gray" },
    { key: "ACCEPTED", tone: "blue" },
    { key: "READY", tone: "amber" },
    { key: "PICKED_UP", tone: "violet" },
    { key: "DELIVERED", tone: "green" },
  ];
  const max = Math.max(1, ...rows.map((row) => byStatus[row.key] ?? 0));
  const offers = stats?.offers;
  const queue = stats?.queue;
  const sockets = (stats?.tracking_connections.sse ?? 0) + (stats?.tracking_connections.ws ?? 0);

  return (
    <section class="card pipeline-card" aria-label="Dispatch pipeline">
      <header class="card-head">
        <div>
          <h2 class="card-title">Dispatch pipeline</h2>
          <p class="card-sub">Orders by stage · {total} total</p>
        </div>
      </header>
      <div class="pipeline-rows">
        {rows.map((row) => {
          const value = byStatus[row.key] ?? 0;
          return (
            <div key={row.key} class={cx("pipe-row", value === 0 && "is-empty")}>
              <span class={cx("pipe-label", `tone-${row.tone}`)}>
                <i class="tone-dot" />
                {statusLabel(row.key)}
              </span>
              <span class="pipe-bar">
                <i class={`pipe-fill tone-bg-${row.tone}`} style={{ width: `${Math.max(value > 0 ? 4 : 0, (value / max) * 100)}%` }} />
              </span>
              <span class="pipe-count mono">{value}</span>
            </div>
          );
        })}
      </div>
      <div class="pipe-foot">
        <span class="pipe-chip">
          <Icon name="timer" size={13} />
          <b class="mono">{offers?.pending ?? 0}</b> pending offers
        </span>
        <span class="pipe-chip">
          <Icon name="layers" size={13} />
          <b class="mono">{queue?.pending_jobs ?? 0}</b> queued jobs
        </span>
        <span class="pipe-chip">
          <Icon name="radio" size={13} />
          <b class="mono">{sockets}</b> live socket{sockets === 1 ? "" : "s"}
        </span>
      </div>
    </section>
  );
}

// ---------- Delays card ----------

function DelaysCard({
  delays,
  rows,
  late,
  atRisk,
  flagged,
  activeOrders,
  onOpen,
}: {
  delays: DelaysResponse | null;
  rows: DelayRow[];
  late: number;
  atRisk: number;
  flagged: number;
  activeOrders: number;
  onOpen: (id: string) => void;
}) {
  const total = delays?.total_orders ?? 0;
  const onTrack = Math.max(0, total - flagged);
  return (
    <section class="card delays-card" aria-label="Delays and risk">
      <header class="card-head">
        <div>
          <h2 class="card-title">Delays &amp; risk</h2>
          <p class="card-sub">Delay classifier on every active order</p>
        </div>
        {delays && (
          <span class={cx("risk-pill", late > 0 ? "risk-late" : flagged > 0 ? "risk-warn" : "risk-ok")}>
            <i />
            {late > 0 ? `${late} late` : flagged > 0 ? `${atRisk} at risk` : "All on track"}
          </span>
        )}
      </header>

      {!delays ? (
        <div class="skeleton-lines" aria-hidden="true">
          <i />
          <i />
          <i />
        </div>
      ) : total === 0 ? (
        <p class="delays-empty">
          No active orders to monitor. New orders are classified automatically as they move.
        </p>
      ) : (
        <>
          <div class="risk-bar" aria-hidden="true">
            <i class="risk-seg risk-seg-late" style={{ width: `${(late / total) * 100}%` }} />
            <i class="risk-seg risk-seg-warn" style={{ width: `${(atRisk / total) * 100}%` }} />
            <i class="risk-seg risk-seg-ok" style={{ width: `${(onTrack / total) * 100}%` }} />
          </div>
          <div class="risk-legend">
            <span>
              <i class="risk-key risk-key-late" /> Late <b class="mono">{late}</b>
            </span>
            <span>
              <i class="risk-key risk-key-warn" /> At risk <b class="mono">{atRisk}</b>
            </span>
            <span>
              <i class="risk-key risk-key-ok" /> On track <b class="mono">{onTrack}</b>
            </span>
          </div>

          {rows.length === 0 ? (
            <div class="delays-ok">
              <span class="delays-ok-icon">
                <Icon name="check-circle" size={17} />
              </span>
              <div>
                <strong>Nothing needs attention</strong>
                <p>Every active order is still inside its promised window.</p>
              </div>
            </div>
          ) : (
            <ul class="delay-list">
              {rows.map((row) => (
                <li key={row.order_id}>
                  <button type="button" class="delay-row" onClick={() => onOpen(row.order_id)}>
                    <span class={cx("delay-mark", row.is_late ? "is-late" : "is-risk")}>
                      <Icon name={row.is_late ? "alert" : "clock"} size={14} />
                    </span>
                    <span class="delay-body">
                      <span class="delay-line">
                        <strong class="mono">{shortId(row.order_id)}</strong>
                        <span class="delay-reason">{row.label || reasonLabel(row.primary_reason)}</span>
                      </span>
                      <small>{row.explanation || row.delay_reason || statusLabel(row.status)}</small>
                    </span>
                    <span class="delay-time">
                      {row.is_late
                        ? `${Math.max(1, Math.round(row.minutes_past_due ?? 0))}m late`
                        : row.eta_seconds !== null && row.eta_seconds !== undefined
                          ? etaText(row.eta_seconds)
                          : "at risk"}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p class="delays-foot">Monitoring {activeOrders} active order{activeOrders === 1 ? "" : "s"} in flight</p>
        </>
      )}
    </section>
  );
}
