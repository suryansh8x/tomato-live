import type { TrackClient, WsClient } from "../types";

const encoder = new TextEncoder();

/** In-memory fan-out for SSE streams and WebSockets attached to one Durable Object. */
export class RealtimeHub {
  private sseByOrder = new Map<string, Set<TrackClient>>();
  private wsByOrder = new Map<string, Set<WsClient>>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;

  addSse(client: TrackClient) {
    let set = this.sseByOrder.get(client.orderId);
    if (!set) {
      set = new Set();
      this.sseByOrder.set(client.orderId, set);
    }
    set.add(client);
    this.ensureHeartbeat();
  }

  removeSse(client: TrackClient) {
    client.closed = true;
    const set = this.sseByOrder.get(client.orderId);
    if (!set) return;
    set.delete(client);
    if (set.size === 0) this.sseByOrder.delete(client.orderId);
    this.stopHeartbeatIfIdle();
  }

  addWs(client: WsClient) {
    let set = this.wsByOrder.get(client.orderId);
    if (!set) {
      set = new Set();
      this.wsByOrder.set(client.orderId, set);
    }
    set.add(client);
  }

  removeWs(client: WsClient) {
    client.closed = true;
    const set = this.wsByOrder.get(client.orderId);
    if (!set) return;
    set.delete(client);
    if (set.size === 0) this.wsByOrder.delete(client.orderId);
  }

  sendSse(client: TrackClient, payload: unknown): boolean {
    if (client.closed) return false;
    try {
      client.controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
      return true;
    } catch {
      this.removeSse(client);
      return false;
    }
  }

  broadcast(orderId: string, payload: unknown) {
    const sse = this.sseByOrder.get(orderId);
    if (sse && sse.size > 0) {
      const chunk = encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
      for (const client of Array.from(sse)) {
        if (client.closed) {
          this.removeSse(client);
          continue;
        }
        try {
          client.controller.enqueue(chunk);
        } catch {
          this.removeSse(client);
        }
      }
    }
    const sockets = this.wsByOrder.get(orderId);
    if (sockets && sockets.size > 0) {
      const text = JSON.stringify(payload);
      for (const client of Array.from(sockets)) {
        if (client.closed || client.ws.readyState !== 1) {
          this.removeWs(client);
          continue;
        }
        try {
          client.ws.send(text);
        } catch {
          this.removeWs(client);
        }
      }
    }
  }

  stats() {
    let sse = 0;
    let ws = 0;
    for (const set of this.sseByOrder.values()) sse += set.size;
    for (const set of this.wsByOrder.values()) ws += set.size;
    return { sse, ws };
  }

  closeAll() {
    for (const set of Array.from(this.sseByOrder.values())) {
      for (const client of Array.from(set)) {
        this.removeSse(client);
        try {
          client.controller.close();
        } catch {
          /* already closed */
        }
      }
    }
    for (const set of Array.from(this.wsByOrder.values())) {
      for (const client of Array.from(set)) {
        this.removeWs(client);
        try {
          client.ws.close(1001, "Server reset");
        } catch {
          /* already closed */
        }
      }
    }
  }

  private ensureHeartbeat() {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => {
      for (const set of Array.from(this.sseByOrder.values())) {
        for (const client of Array.from(set)) {
          if (client.closed) {
            this.removeSse(client);
            continue;
          }
          try {
            client.controller.enqueue(encoder.encode(`: keep-alive ${Date.now()}\n\n`));
          } catch {
            this.removeSse(client);
          }
        }
      }
    }, 15000);
  }

  private stopHeartbeatIfIdle() {
    if (this.sseByOrder.size === 0 && this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }
}
