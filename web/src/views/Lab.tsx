import { useEffect, useMemo, useState } from "preact/hooks";
import { ApiError, createEvalActors, fetchRider, fetchSurge, resetCity } from "../api";
import { Icon } from "../components/Icon";
import { RunConsoleInline } from "../components/RunConsole";
import { Spinner, SurgeBadge } from "../components/ui";
import { cityPreset, nextDemoSpot } from "../cities";
import { MENU_COMBOS, SCENARIOS, comboTotal, isDemoRunning, placeDemoOrder, runScenario } from "../demo";
import { addActors, clearActors, navigate, openOpsOrder, openTrack, setSession, toast, toastError, useApp } from "../store";
import type { Order } from "../types";
import { copyText, cx, money, plural, shortId } from "../utils";

export function LabView() {
  const app = useApp();
  const { city, actors, demoRun, citySummary, session } = app;
  const preset = useMemo(() => cityPreset(city), [city]);

  return (
    <div class="page lab-page">
      <header class="page-head">
        <div class="page-head-text">
          <p class="eyebrow">Toolkit · {preset.label}</p>
          <h1 class="display">
            Make it <em>misbehave.</em>
          </h1>
          <p class="lede">
            Scripted scenarios, an actor factory and an order composer — every tool calls the same public API your apps use, against
            shard <code class="code">{city}</code>.
          </p>
        </div>
        <div class="page-head-actions">
          <a class="btn btn-surface" href="/docs" target="_blank" rel="noreferrer">
            <Icon name="book" size={16} />
            Swagger docs
            <Icon name="external" size={13} />
          </a>
        </div>
      </header>

      <section class="lab-section">
        <div class="lab-section-head">
          <div>
            <h2 class="lab-h2">Scripted scenarios</h2>
            <p class="card-sub">Real orders through the real state machine — one run at a time, with a live log.</p>
          </div>
          <span class="lab-section-note">
            <Icon name="info" size={14} />
            Time-compressed for demos: movement is sped up, every API rule still applies.
          </span>
        </div>
        <div class="scenario-grid">
          {SCENARIOS.map((scenario) => {
            const active = demoRun?.status === "running" && demoRun.kind === scenario.kind;
            const anyRunning = demoRun?.status === "running";
            return (
              <article key={scenario.kind} class={cx("scenario-card card", `accent-${scenario.accent}`, active && "is-active")}>
                <div class="scenario-top">
                  <span class="scenario-icon">
                    <Icon name={scenario.icon} size={20} />
                  </span>
                  <span class="scenario-duration mono">{scenario.duration}</span>
                </div>
                <h3 class="scenario-title">{scenario.title}</h3>
                <p class="scenario-tagline">{scenario.tagline}</p>
                <p class="scenario-blurb">{scenario.blurb}</p>
                <ol class="scenario-steps">
                  {scenario.steps.map((step, index) => (
                    <li key={step}>
                      <i>{index + 1}</i>
                      {step}
                    </li>
                  ))}
                </ol>
                <div class="scenario-foot">
                  <span class="scenario-note">
                    {active ? `Running · step ${demoRun!.stepIndex + 1}/${demoRun!.steps.length}` : anyRunning ? "Another run is in progress" : `Runs in shard ${city}`}
                  </span>
                  <button
                    type="button"
                    class={cx("btn btn-primary btn-sm scenario-run", active && "is-running")}
                    disabled={anyRunning}
                    onClick={() => void runScenario(scenario.kind)}
                  >
                    {active ? <Spinner size={15} /> : <Icon name="play" size={14} />}
                    {active ? "Running…" : "Run scenario"}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
        <RunConsoleInline />
      </section>

      <div class="lab-grid">
        <ActorForge city={city} />
        <OrderComposer city={city} />
        <SurgeLab city={city} />
        <ShardTools city={city} summary={citySummary} session={session} />
      </div>
    </div>
  );
}

// ---------- Actor forge ----------

function ActorForge({ city }: { city: string }) {
  const { actors } = useApp();
  const [riders, setRiders] = useState(1);
  const [restaurants, setRestaurants] = useState(1);
  const [customers, setCustomers] = useState(2);
  const [capacity, setCapacity] = useState(2);
  const [busy, setBusy] = useState(false);

  async function create(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      const spot = nextDemoSpot(city);
      const res = await createEvalActors(city, {
        riders,
        restaurants,
        customers,
        rider_capacity: capacity,
        near: spot,
      });
      addActors({
        riders: res.riders.map((rider) => ({ ...rider, capacity: rider.capacity ?? capacity, spot: { ...spot } })),
        restaurants: res.restaurants.map((r) => ({ ...r, spot: { ...spot } })),
        customers: res.customers.map((c) => ({ ...c, spot: { ...spot } })),
      });
      toast({
        title: "Actors created",
        text: `${plural(res.riders.length, "rider")}, ${plural(res.restaurants.length, "restaurant")}, ${plural(res.customers.length, "customer")} — ready in your saved list.`,
        tone: "success",
      });
    } catch (err) {
      toastError(err, "Could not create actors");
    } finally {
      setBusy(false);
    }
  }

  async function copyToken(label: string, token: string): Promise<void> {
    const ok = await copyText(token);
    toast(ok ? { title: "Token copied", text: `${label} JWT is on your clipboard.`, tone: "success", duration: 2600 } : { text: "Couldn't copy token", tone: "warn" });
  }

  async function rideAs(id: string): Promise<void> {
    const rider = actors.riders.find((r) => r.id === id);
    if (!rider) return;
    let spot = rider.spot;
    if (!spot) {
      try {
        const info = await fetchRider(city, rider.token, rider.id);
        if (info.location) spot = { lat: info.location.lat, lng: info.location.lng };
      } catch {
        /* fall back to the city center */
      }
    }
    setSession({
      riderId: rider.id,
      riderToken: rider.token,
      riderCapacity: rider.capacity ?? 2,
      riderSpot: spot ?? cityPreset(city).center,
      riderSource: "manual",
    });
    navigate("rider");
  }

  return (
    <section class="card lab-card actors-card">
      <header class="card-head">
        <div>
          <h2 class="card-title">Actor forge</h2>
          <p class="card-sub">
            <code class="code">POST /api/eval/actors</code> — signed JWTs placed on a fresh spot near the center
          </p>
        </div>
        <span class="lab-tag">Eval hook</span>
      </header>

      <div class="stepper-row">
        <NumberStepper label="Riders" value={riders} onChange={setRiders} min={0} max={20} />
        <NumberStepper label="Restaurants" value={restaurants} onChange={setRestaurants} min={0} max={10} />
        <NumberStepper label="Customers" value={customers} onChange={setCustomers} min={0} max={25} />
      </div>
      <div class="forge-capacity">
        <span class="eyebrow">Rider capacity</span>
        <div class="segmented">
          {[1, 2, 3].map((value) => (
            <button key={value} type="button" class={cx("segmented-btn", capacity === value && "is-active")} onClick={() => setCapacity(value)}>
              {value} order{value === 1 ? "" : "s"}
            </button>
          ))}
        </div>
      </div>
      <button type="button" class="btn btn-primary forge-submit" disabled={busy || riders + restaurants + customers === 0} onClick={() => void create()}>
        {busy ? <Spinner size={16} /> : <Icon name="users" size={16} />}
        {busy ? "Minting actors…" : `Create ${riders + restaurants + customers} actor${riders + restaurants + customers === 1 ? "" : "s"}`}
      </button>

      <div class="actor-groups">
        <ActorGroup
          title="Riders"
          icon="bike"
          items={actors.riders.slice().reverse().map((r) => ({
            id: r.id,
            token: r.token,
            meta: `capacity ${r.capacity ?? "—"}`,
            name: `Rider ${shortId(r.id)}`,
            action: { label: "Ride as", run: () => void rideAs(r.id) },
          }))}
          onCopy={copyToken}
        />
        <ActorGroup
          title="Restaurants"
          icon="store"
          items={actors.restaurants.slice().reverse().map((r) => ({ id: r.id, token: r.token, meta: "kitchen", name: `Kitchen ${shortId(r.id)}` }))}
          onCopy={copyToken}
        />
        <ActorGroup
          title="Customers"
          icon="user"
          items={actors.customers.slice().reverse().map((c) => ({ id: c.id, token: c.token, meta: "customer", name: `Customer ${shortId(c.id)}` }))}
          onCopy={copyToken}
        />
      </div>
      {(actors.riders.length > 0 || actors.restaurants.length > 0 || actors.customers.length > 0) && (
        <div class="forge-foot">
          <span>
            {actors.riders.length + actors.restaurants.length + actors.customers.length} saved in this browser for shard {city} (most recent 10 riders, 8 restaurants, 12 customers).
          </span>
          <button type="button" class="link-btn" onClick={() => clearActors()}>
            Clear saved actors
          </button>
        </div>
      )}
    </section>
  );
}

function NumberStepper({ label, value, onChange, min, max }: { label: string; value: number; onChange: (value: number) => void; min: number; max: number }) {
  return (
    <div class="stepper">
      <span class="eyebrow">{label}</span>
      <div class="stepper-control">
        <button type="button" class="stepper-btn" aria-label={`Decrease ${label}`} disabled={value <= min} onClick={() => onChange(Math.max(min, value - 1))}>
          <Icon name="minus" size={14} />
        </button>
        <strong class="mono">{value}</strong>
        <button type="button" class="stepper-btn" aria-label={`Increase ${label}`} disabled={value >= max} onClick={() => onChange(Math.min(max, value + 1))}>
          <Icon name="plus" size={14} />
        </button>
      </div>
    </div>
  );
}

interface ActorRowModel {
  id: string;
  token: string;
  name: string;
  meta: string;
  action?: { label: string; run: () => void };
}

function ActorGroup({
  title,
  icon,
  items,
  onCopy,
}: {
  title: string;
  icon: "bike" | "store" | "user";
  items: ActorRowModel[];
  onCopy: (label: string, token: string) => void;
}) {
  return (
    <div class="actor-group">
      <div class="actor-group-head">
        <span class="eyebrow">
          <Icon name={icon} size={13} /> {title}
        </span>
        <span class="actor-count mono">{items.length}</span>
      </div>
      {items.length === 0 ? (
        <p class="actor-empty">None yet</p>
      ) : (
        <ul class="actor-list">
          {items.slice(0, 6).map((item) => (
            <li key={item.id}>
              <span class="actor-text">
                <strong>{item.name}</strong>
                <small class="mono">
                  {item.id} · {item.meta}
                </small>
              </span>
              <span class="actor-actions">
                {item.action && (
                  <button type="button" class="btn btn-ghost btn-xs" onClick={item.action.run}>
                    {item.action.label}
                  </button>
                )}
                <button type="button" class="icon-ghost" title="Copy JWT" aria-label={`Copy JWT for ${item.name}`} onClick={() => onCopy(item.name, item.token)}>
                  <Icon name="copy" size={13} />
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------- Order composer ----------

interface ComposedOrder {
  id: string;
  total: number;
  currency: string;
  comboLabel: string;
  customerToken: string;
  surgeMultiplier: number;
  at: number;
}

function OrderComposer({ city }: { city: string }) {
  const { actors } = useApp();
  const [customerId, setCustomerId] = useState("");
  const [restaurantId, setRestaurantId] = useState("");
  const [comboIndex, setComboIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<ComposedOrder[]>([]);

  useEffect(() => {
    if (!actors.customers.some((c) => c.id === customerId)) {
      setCustomerId(actors.customers[actors.customers.length - 1]?.id ?? "");
    }
    if (!actors.restaurants.some((r) => r.id === restaurantId)) {
      setRestaurantId(actors.restaurants[actors.restaurants.length - 1]?.id ?? "");
    }
  }, [actors, customerId, restaurantId]);

  const hasActors = actors.customers.length > 0 && actors.restaurants.length > 0;
  const latest = created[0] ?? null;

  async function place(): Promise<void> {
    if (busy) return;
    const customer = actors.customers.find((c) => c.id === customerId);
    const restaurant = actors.restaurants.find((r) => r.id === restaurantId);
    if (!customer || !restaurant) {
      toast({ title: "Pick actors first", text: "Create a customer and a restaurant in the Actor forge.", tone: "warn" });
      return;
    }
    setBusy(true);
    try {
      const order: Order = await placeDemoOrder(city, customer.token, restaurant.id, comboIndex);
      const entry: ComposedOrder = {
        id: order.id,
        total: order.total,
        currency: order.currency || "USD",
        comboLabel: MENU_COMBOS[comboIndex % MENU_COMBOS.length].label,
        customerToken: customer.token,
        surgeMultiplier: order.surge_multiplier ?? 1,
        at: Date.now(),
      };
      setCreated((prev) => [entry, ...prev].slice(0, 6));
      toast({
        title: "Order placed & paid",
        text: `${shortId(order.id)} · ${money(order.total, entry.currency)} · payment_status=SUCCEEDED`,
        tone: "success",
        action: { label: "Open in console", run: () => openOpsOrder(order.id, city) },
      });
    } catch (err) {
      toastError(err, "Could not place the order");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section class="card lab-card composer-card">
      <header class="card-head">
        <div>
          <h2 class="card-title">Order composer</h2>
          <p class="card-sub">
            <code class="code">POST /api/orders</code> + signed <code class="code">payment.succeeded</code> webhook
          </p>
        </div>
        <span class="lab-tag">Pipeline</span>
      </header>

      {!hasActors ? (
        <div class="composer-empty">
          <span class="composer-empty-icon">
            <Icon name="users" size={20} />
          </span>
          <div>
            <strong>Create a customer and a restaurant first</strong>
            <p>Use the Actor forge to mint a starter set, then come back here to place a real paid order.</p>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              onClick={async () => {
                try {
                  const spot = nextDemoSpot(city);
                  const res = await createEvalActors(city, { riders: 1, restaurants: 1, customers: 2, rider_capacity: 2, near: spot });
                  addActors({
                    riders: res.riders.map((r) => ({ ...r, capacity: r.capacity ?? 2, spot: { ...spot } })),
                    restaurants: res.restaurants.map((r) => ({ ...r, spot: { ...spot } })),
                    customers: res.customers.map((c) => ({ ...c, spot: { ...spot } })),
                  });
                  toast({ title: "Starter set ready", text: "1 rider, 1 restaurant and 2 customers added.", tone: "success" });
                } catch (err) {
                  toastError(err, "Could not create the starter set");
                }
              }}
            >
              <Icon name="plus" size={14} />
              Create starter set
            </button>
          </div>
        </div>
      ) : (
        <form
          class="composer-form"
          onSubmit={(event) => {
            event.preventDefault();
            void place();
          }}
        >
          <div class="composer-row">
            <label class="field">
              <span class="eyebrow">Customer</span>
              <select class="input select" value={customerId} onChange={(event) => setCustomerId((event.currentTarget as HTMLSelectElement).value)}>
                {actors.customers.slice().reverse().map((c) => (
                  <option key={c.id} value={c.id}>
                    Customer {shortId(c.id, 8)}
                  </option>
                ))}
              </select>
            </label>
            <label class="field">
              <span class="eyebrow">Restaurant</span>
              <select class="input select" value={restaurantId} onChange={(event) => setRestaurantId((event.currentTarget as HTMLSelectElement).value)}>
                {actors.restaurants.slice().reverse().map((r) => (
                  <option key={r.id} value={r.id}>
                    Kitchen {shortId(r.id, 8)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div class="field">
            <span class="eyebrow">Menu combo</span>
            <div class="combo-list">
              {MENU_COMBOS.map((combo, index) => (
                <button
                  key={combo.label}
                  type="button"
                  class={cx("combo-option", comboIndex === index && "is-active")}
                  onClick={() => setComboIndex(index)}
                >
                  <span class="combo-radio" />
                  <span class="combo-text">
                    <strong>{combo.label}</strong>
                    <small>{combo.items.map((item) => `${item.qty}× ${item.name}`).join(" · ")}</small>
                  </span>
                  <span class="combo-price mono">{money(comboTotal(index), "USD")}</span>
                </button>
              ))}
            </div>
          </div>
          <button type="submit" class="btn btn-primary btn-lg composer-submit" disabled={busy}>
            {busy ? <Spinner size={17} /> : <Icon name="credit" size={17} />}
            {busy ? "Placing & paying…" : `Place & pay · ${money(comboTotal(comboIndex), "USD")}`}
          </button>
          <p class="composer-hint">
            Places a paid <code class="code">PLACED</code> order, then open it in the console to let the kitchen accept and mark it READY.
          </p>
        </form>
      )}

      {latest && (
        <div class="composer-result">
          <div class="composer-result-head">
            <span class="live-dot live-dot-basil is-pulsing" />
            <strong class="mono">{shortId(latest.id, 8)}</strong>
            <span class="badge badge-blue badge-sm">Placed</span>
            <span class="badge badge-green badge-sm">
              <Icon name="check" size={12} /> Paid {money(latest.total, latest.currency)}
            </span>
            {latest.surgeMultiplier > 1.01 && <SurgeBadge multiplier={latest.surgeMultiplier} size="sm" />}
            <span class="composer-result-combo">{latest.comboLabel}</span>
          </div>
          <div class="composer-result-actions">
            <button type="button" class="btn btn-tomato btn-sm" onClick={() => openTrack(latest.id, latest.customerToken, "lookup", city)}>
              <Icon name="navigation" size={13} />
              Open in Track
            </button>
            <button type="button" class="btn btn-surface btn-sm" onClick={() => openOpsOrder(latest.id, city)}>
              <Icon name="radar" size={14} />
              Open in console
            </button>
            <span class="composer-result-hint">Next: accept & mark READY in the console drawer.</span>
          </div>
          {created.length > 1 && (
            <ul class="composer-history">
              {created.slice(1).map((item) => (
                <li key={item.id}>
                  <span class="mono">{shortId(item.id)}</span>
                  <span>{item.comboLabel}</span>
                  <span class="mono">{money(item.total, item.currency)}</span>
                  <button type="button" class="link-btn" onClick={() => openTrack(item.id, item.customerToken, "lookup", city)}>
                    Track
                  </button>
                  <button type="button" class="link-btn" onClick={() => openOpsOrder(item.id, city)}>
                    Console
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

// ---------- Surge lab ----------

function SurgeLab({ city }: { city: string }) {
  const preset = useMemo(() => cityPreset(city), [city]);
  const [live, setLive] = useState<Awaited<ReturnType<typeof fetchSurge>> | null>(null);
  const [totalInput, setTotalInput] = useState("25");
  const [quote, setQuote] = useState<Awaited<ReturnType<typeof fetchSurge>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLive(null);
    setQuote(null);
    fetchSurge(city, { lat: preset.center.lat, lng: preset.center.lng })
      .then((res) => {
        if (!cancelled) setLive(res);
      })
      .catch(() => {
        /* ignore */
      });
    return () => {
      cancelled = true;
    };
  }, [city, preset.center.lat, preset.center.lng, tick]);

  useEffect(() => {
    const total = Number(totalInput);
    if (!Number.isFinite(total) || total < 0) {
      setQuote(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetchSurge(city, { lat: preset.center.lat, lng: preset.center.lng, total });
        if (!cancelled) setQuote(res);
      } catch {
        if (!cancelled) setQuote(null);
      }
    }, 320);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [city, totalInput, preset.center.lat, preset.center.lng, tick, live?.computed_at]);

  async function refresh(): Promise<void> {
    setBusy(true);
    setTick((n) => n + 1);
    window.setTimeout(() => setBusy(false), 500);
  }

  const total = Number(totalInput);
  const validTotal = Number.isFinite(total) && total >= 0;

  return (
    <section class="card lab-card surge-lab-card">
      <header class="card-head">
        <div>
          <h2 class="card-title">Surge calculator</h2>
          <p class="card-sub">
            <code class="code">GET /api/surge</code> — paid open orders ÷ free rider slots
          </p>
        </div>
        <button type="button" class="btn btn-surface btn-sm" onClick={() => void refresh()} disabled={busy}>
          {busy ? <Spinner size={14} /> : <Icon name="refresh" size={14} />}
          Refresh
        </button>
      </header>

      <div class="surge-lab-live">
        <div class="surge-lab-big">
          <span class="eyebrow">Live at {preset.label} center</span>
          <div class="surge-lab-number">
            <strong class="mono">{live ? `${live.multiplier.toFixed(live.multiplier % 1 === 0 ? 1 : 2)}×` : "—"}</strong>
            {live && <SurgeBadge multiplier={live.multiplier} level={live.level} />}
          </div>
        </div>
        <dl class="surge-lab-stats">
          <div>
            <dt>Demand</dt>
            <dd class="mono">{live ? live.demand_orders : "—"}</dd>
          </div>
          <div>
            <dt>Supply slots</dt>
            <dd class="mono">{live ? live.supply_slots : "—"}</dd>
          </div>
          <div>
            <dt>Ratio</dt>
            <dd class="mono">{live ? live.ratio ?? "∞" : "—"}</dd>
          </div>
          <div>
            <dt>Zone</dt>
            <dd class="mono">{live?.zone ?? "—"}</dd>
          </div>
        </dl>
      </div>

      <div class="surge-lab-quote">
        <label class="field surge-lab-input">
          <span class="eyebrow">Order total</span>
          <div class="input-icon">
            <span class="input-prefix">$</span>
            <input
              class="input mono"
              type="number"
              min="0"
              step="1"
              inputMode="decimal"
              value={totalInput}
              onInput={(event) => setTotalInput((event.currentTarget as HTMLInputElement).value)}
            />
          </div>
        </label>
        <div class="surge-lab-breakdown">
          <div>
            <span>Customer surge fee</span>
            <strong class="mono">{quote ? money(quote.fee ?? 0, "USD") : "—"}</strong>
          </div>
          <div>
            <span>Total with surge</span>
            <strong class="mono">{quote && validTotal ? money(quote.total_with_surge ?? total, "USD") : "—"}</strong>
          </div>
          <div>
            <span>Base rider payout</span>
            <strong class="mono">{quote ? money(quote.base_rider_payout ?? 0, "USD") : "—"}</strong>
          </div>
          <div class="is-highlight">
            <span>Rider payout · priority</span>
            <strong class="mono">{quote ? money(quote.rider_payout ?? 0, "USD") : "—"}</strong>
          </div>
        </div>
      </div>
      <p class="lab-footnote">
        Surge is recomputed when an order turns READY and when dispatch offers it; the rider payout including bonus is locked on the offer
        and the customer's original <code class="code">total</code> is never mutated.
      </p>
    </section>
  );
}

// ---------- Shard tools ----------

function ShardTools({
  city,
  summary,
  session,
}: {
  city: string;
  summary: ReturnType<typeof useApp>["citySummary"];
  session: ReturnType<typeof useApp>["session"];
}) {
  const [confirming, setConfirming] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [copied, setCopied] = useState(false);
  const preset = cityPreset(city);

  async function reset(): Promise<void> {
    if (resetting) return;
    if (isDemoRunning()) {
      toast({ title: "Scenario running", text: "Cancel the running scenario before resetting the shard.", tone: "warn" });
      return;
    }
    setResetting(true);
    try {
      await resetCity(city);
      clearActors();
      setSession({
        trackOrderId: undefined,
        trackToken: undefined,
        trackSource: undefined,
        riderId: undefined,
        riderToken: undefined,
        riderCapacity: undefined,
        riderSpot: undefined,
        riderSource: undefined,
      });
      setConfirming(false);
      toast({
        title: "Shard reset",
        text: `Orders, riders, offers, payments and jobs in “${city}” were deleted.`,
        tone: "success",
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        toast({ title: "Slow down", text: `Rate limited — try again in ${err.retryAfter ?? 30}s.`, tone: "warn" });
      } else {
        toastError(err, "Could not reset the shard");
      }
    } finally {
      setResetting(false);
    }
  }

  async function copyBase(): Promise<void> {
    const ok = await copyText(window.location.origin);
    setCopied(ok);
    if (ok) {
      toast({ text: "API base URL copied", tone: "success", duration: 2200 });
      window.setTimeout(() => setCopied(false), 1600);
    }
  }

  return (
    <section class="card lab-card shard-tools-card">
      <header class="card-head">
        <div>
          <h2 class="card-title">Shard & session</h2>
          <p class="card-sub">Everything here is isolated to one Durable Object per city</p>
        </div>
        <span class="lab-tag lab-tag-ink">DO · {city}</span>
      </header>

      <dl class="shard-kv">
        <div>
          <dt>City shard</dt>
          <dd>
            <strong>{preset.label}</strong> <code class="code">{city}</code>
          </dd>
        </div>
        <div>
          <dt>API base</dt>
          <dd class="shard-base">
            <code class="code">{window.location.origin}</code>
            <button type="button" class="icon-ghost" aria-label="Copy API base URL" onClick={() => void copyBase()}>
              <Icon name={copied ? "check" : "copy"} size={13} />
            </button>
          </dd>
        </div>
        <div>
          <dt>Docs</dt>
          <dd class="shard-links">
            <a href="/docs" target="_blank" rel="noreferrer">
              Swagger UI <Icon name="external" size={12} />
            </a>
            <a href="/openapi.json" target="_blank" rel="noreferrer">
              openapi.json <Icon name="external" size={12} />
            </a>
            <a href="/health" target="_blank" rel="noreferrer">
              health <Icon name="external" size={12} />
            </a>
          </dd>
        </div>
        <div>
          <dt>Right now</dt>
          <dd class="shard-counts">
            <span>
              <b class="mono">{summary?.orders.total ?? "—"}</b> orders
            </span>
            <span>
              <b class="mono">{summary?.orders.active ?? "—"}</b> active
            </span>
            <span>
              <b class="mono">{summary?.riders.online ?? "—"}</b> riders online
            </span>
            <span>
              <b class="mono">{summary?.queue.pending_jobs ?? "—"}</b> queued jobs
            </span>
            <span>
              <b class="mono">{(summary?.tracking_connections.sse ?? 0) + (summary?.tracking_connections.ws ?? 0)}</b> sockets
            </span>
          </dd>
        </div>
        <div>
          <dt>Local session</dt>
          <dd class="shard-session">
            {session.trackOrderId ? (
              <span>
                Tracking <code class="code">{shortId(session.trackOrderId)}</code>
              </span>
            ) : (
              <span class="muted">No tracked order</span>
            )}
            {session.riderId ? (
              <span>
                Riding as <code class="code">Rider {shortId(session.riderId)}</code>
              </span>
            ) : (
              <span class="muted">No rider selected</span>
            )}
          </dd>
        </div>
      </dl>

      <div class={cx("danger-zone", confirming && "is-confirming")}>
        <div class="danger-text">
          <strong>
            <Icon name="alert" size={15} />
            Reset this shard
          </strong>
          <p>
            Calls <code class="code">POST /api/eval/reset</code>. Deletes every order, rider, offer, job, payment and rate-limit counter in
            shard <code class="code">{city}</code>. Other shards are untouched.
          </p>
        </div>
        {confirming ? (
          <div class="danger-actions">
            <button type="button" class="btn btn-danger btn-sm" disabled={resetting} onClick={() => void reset()}>
              {resetting ? <Spinner size={14} /> : <Icon name="trash" size={14} />}
              {resetting ? "Resetting…" : `Yes, wipe “${city}”`}
            </button>
            <button type="button" class="btn btn-ghost btn-sm" onClick={() => setConfirming(false)} disabled={resetting}>
              Keep data
            </button>
          </div>
        ) : (
          <button type="button" class="btn btn-surface btn-sm danger-trigger" onClick={() => setConfirming(true)}>
            <Icon name="trash" size={14} />
            Reset shard…
          </button>
        )}
      </div>
    </section>
  );
}

