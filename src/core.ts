import type { Env } from "./env";
import { randomHex } from "./lib/bytes";
import { handleApi } from "./app";
import { buildTrackingEvent } from "./modules/orders";
import { runAlarm } from "./modules/dispatch";
import { RealtimeHub } from "./modules/realtime";
import type { OrderRow, TrackClient, WsClient } from "./types";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS restaurants (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS customers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS riders (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    capacity INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rider_locations (
    rider_id TEXT PRIMARY KEY,
    lat REAL NOT NULL,
    lng REAL NOT NULL,
    geo_cell TEXT NOT NULL,
    last_seen INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_rider_locations_cell ON rider_locations(geo_cell)`,
  `CREATE INDEX IF NOT EXISTS idx_rider_locations_seen ON rider_locations(last_seen)`,
  `CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL,
    restaurant_id TEXT NOT NULL,
    status TEXT NOT NULL,
    total REAL NOT NULL,
    currency TEXT NOT NULL DEFAULT 'USD',
    payment_status TEXT NOT NULL DEFAULT 'PENDING',
    paid_amount REAL,
    payment_id TEXT,
    idempotency_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    items_json TEXT NOT NULL DEFAULT '[]',
    delivery_lat REAL NOT NULL,
    delivery_lng REAL NOT NULL,
    rider_id TEXT,
    batch_id TEXT,
    batch_size INTEGER,
    route_sequence INTEGER,
    estimated_prep_seconds INTEGER NOT NULL,
    promised_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    accepted_at INTEGER,
    ready_at INTEGER,
    assigned_at INTEGER,
    picked_up_at INTEGER,
    delivered_at INTEGER,
    cancelled_at INTEGER,
    cancel_reason TEXT,
    eta_seconds INTEGER,
    eta_updated_at INTEGER,
    distance_remaining_km REAL,
    dispatch_rounds INTEGER NOT NULL DEFAULT 0,
    surge_multiplier REAL NOT NULL DEFAULT 1,
    surge_fee REAL NOT NULL DEFAULT 0,
    rider_payout REAL NOT NULL DEFAULT 0,
    surge_level TEXT NOT NULL DEFAULT 'NORMAL',
    surge_supply INTEGER NOT NULL DEFAULT 0,
    surge_demand INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id)`,
  `CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id)`,
  `CREATE INDEX IF NOT EXISTS idx_orders_rider_status ON orders(rider_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status)`,
  `CREATE TABLE IF NOT EXISTS idempotency (
    customer_id TEXT NOT NULL,
    key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    order_id TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    response_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (customer_id, key)
  )`,
  `CREATE TABLE IF NOT EXISTS offers (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    rider_id TEXT NOT NULL,
    status TEXT NOT NULL,
    distance_km REAL NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    responded_at INTEGER,
    batch_id TEXT,
    batch_size INTEGER NOT NULL DEFAULT 1,
    route_sequence INTEGER NOT NULL DEFAULT 1,
    surge_multiplier REAL NOT NULL DEFAULT 1,
    base_payout REAL NOT NULL DEFAULT 0,
    rider_payout REAL NOT NULL DEFAULT 0,
    surge_bonus REAL NOT NULL DEFAULT 0,
    UNIQUE (order_id, rider_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_offers_order ON offers(order_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_offers_rider ON offers(rider_id, status, expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_offers_expiry ON offers(status, expires_at)`,
  `CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    order_id TEXT NOT NULL,
    available_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    priority REAL NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    UNIQUE (type, order_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs(available_at)`,
  `CREATE TABLE IF NOT EXISTS payments (
    event_id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    amount REAL NOT NULL,
    type TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    outcome TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_payments_order ON payments(order_id)`,
  `CREATE TABLE IF NOT EXISTS rate_limits (
    key TEXT PRIMARY KEY,
    window_start INTEGER NOT NULL,
    count INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start)`,
];

/**
 * Single-city coordinator. SQLite-backed Durable Object storage serializes every
 * dispatch/accept transaction; alarms drive the durable dispatch queue off the HTTP path.
 */
export class TomatoCore {
  readonly hub = new RealtimeHub();

  constructor(
    public readonly ctx: DurableObjectState,
    public readonly env: Env,
  ) {
    ctx.blockConcurrencyWhile(async () => {
      this.migrate();
      await this.scheduleNextAlarm();
    });
  }

  private migrate() {
    for (const statement of SCHEMA) this.ctx.storage.sql.exec(statement);
    // Forward-compatible additive migrations for Durable Objects created before v1.1.
    for (const [column, definition] of [
      ["surge_multiplier", "REAL NOT NULL DEFAULT 1"],
      ["surge_fee", "REAL NOT NULL DEFAULT 0"],
      ["rider_payout", "REAL NOT NULL DEFAULT 0"],
      ["surge_level", "TEXT NOT NULL DEFAULT 'NORMAL'"],
      ["surge_supply", "INTEGER NOT NULL DEFAULT 0"],
      ["surge_demand", "INTEGER NOT NULL DEFAULT 0"],
    ] as const) {
      this.ensureColumn("orders", column, definition);
    }
    for (const [column, definition] of [
      ["surge_multiplier", "REAL NOT NULL DEFAULT 1"],
      ["base_payout", "REAL NOT NULL DEFAULT 0"],
      ["rider_payout", "REAL NOT NULL DEFAULT 0"],
      ["surge_bonus", "REAL NOT NULL DEFAULT 0"],
    ] as const) {
      this.ensureColumn("offers", column, definition);
    }
    this.ensureColumn("jobs", "priority", "REAL NOT NULL DEFAULT 1");
    try {
      this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_priority ON jobs(priority, available_at)`);
    } catch {
      /* index is an optimization; ignore if an old table layout rejects it */
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.ctx.storage.sql.exec(`PRAGMA table_info(${table})`).toArray() as unknown as Array<{ name: string }>;
    if (!columns.some((c) => c.name === column)) {
      this.ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  all<T>(query: string, ...bindings: unknown[]): T[] {
    return this.ctx.storage.sql.exec(query, ...bindings).toArray() as unknown as T[];
  }

  first<T>(query: string, ...bindings: unknown[]): T | null {
    const rows = this.all<T>(query, ...bindings);
    return rows.length > 0 ? rows[0] : null;
  }

  exec(query: string, ...bindings: unknown[]): void {
    const cursor = this.ctx.storage.sql.exec(query, ...bindings);
    cursor.toArray(); // drain so writes are applied before returning
  }

  tx<T>(fn: () => T): T {
    return this.ctx.storage.transactionSync(fn);
  }

  async fetch(request: Request): Promise<Response> {
    return handleApi(this, request);
  }

  async alarm(): Promise<void> {
    await runAlarm(this);
  }

  /** Set the single DO alarm to the earliest pending job or offer expiry. */
  async scheduleNextAlarm(): Promise<void> {
    const job = this.first<{ at: number | null }>(`SELECT MIN(available_at) AS at FROM jobs`);
    const offer = this.first<{ at: number | null }>(`SELECT MIN(expires_at) AS at FROM offers WHERE status = 'PENDING'`);
    const times = [job?.at, offer?.at].filter((v): v is number => typeof v === "number");
    if (times.length === 0) {
      const current = await this.ctx.storage.getAlarm();
      if (current !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    const next = Math.min(...times);
    await this.ctx.storage.setAlarm(Math.max(next, Date.now()));
  }

  /** Open an SSE stream for an order. The initial snapshot is sent immediately. */
  openSse(req: Request, order: OrderRow, userId: string): Response {
    let client: TrackClient | null = null;
    const hub = this.hub;
    const self = this;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const c: TrackClient = { id: randomHex(6), orderId: order.id, userId, controller, closed: false };
        client = c;
        hub.addSse(c);
        hub.sendSse(c, buildTrackingEvent(self, order, "snapshot"));
        req.signal.addEventListener("abort", () => {
          if (c.closed) return;
          hub.removeSse(c);
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        });
      },
      cancel() {
        if (client && !client.closed) hub.removeSse(client);
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  /** WebSocket channel on the same tracking URL. Sends the same JSON payloads as SSE data. */
  openWebSocket(order: OrderRow, userId: string): Response {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    const record: WsClient = { id: randomHex(6), orderId: order.id, userId, ws: server, closed: false };
    this.hub.addWs(record);
    const cleanup = () => this.hub.removeWs(record);
    server.addEventListener("close", cleanup);
    server.addEventListener("error", cleanup);
    server.addEventListener("message", (event) => {
      if (event.data === "ping" || event.data === '"ping"') {
        try {
          server.send(JSON.stringify({ type: "pong", timestamp: new Date().toISOString() }));
        } catch {
          cleanup();
        }
      }
    });
    try {
      server.send(JSON.stringify(buildTrackingEvent(this, order, "snapshot")));
    } catch {
      cleanup();
    }
    return new Response(null, { status: 101, webSocket: client } as unknown as ResponseInit);
  }

  /** Clears all state and pending work. Only exposed through the eval hook. */
  resetAll(): void {
    this.hub.closeAll();
    this.tx(() => {
      for (const table of ["restaurants", "customers", "riders", "rider_locations", "orders", "idempotency", "offers", "jobs", "payments", "rate_limits"]) {
        this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
      }
    });
    void this.ctx.storage.deleteAlarm();
  }
}
