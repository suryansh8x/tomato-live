export type View = "ops" | "track" | "rider" | "lab";

export interface LatLng {
  lat: number;
  lng: number;
}

export interface BasicActor {
  id: string;
  token: string;
  name?: string;
  spot?: LatLng;
}

export interface RiderActor extends BasicActor {
  capacity: number;
  spot?: LatLng;
}

export interface Actors {
  riders: RiderActor[];
  restaurants: BasicActor[];
  customers: BasicActor[];
}

export type OrderStatus = "PLACED" | "ACCEPTED" | "READY" | "PICKED_UP" | "DELIVERED" | "CANCELLED";

export interface OrderItem {
  name?: string;
  qty?: number;
  price?: number;
  [k: string]: unknown;
}

export interface Order {
  id: string;
  status: OrderStatus;
  total: number;
  currency?: string;
  payment_status?: string;
  paid?: boolean;
  paid_amount?: number | null;
  payment_id?: string | null;
  customer_id?: string;
  restaurant_id?: string;
  restaurant?: { id: string; name?: string | null; lat?: number | null; lng?: number | null };
  rider_id?: string | null;
  rider?: { id: string; name?: string | null; capacity?: number | null; online?: boolean } | null;
  rider_location?: { lat: number; lng: number; last_seen?: string; last_seen_ms?: number; online?: boolean } | null;
  rider_lat?: number | null;
  rider_lng?: number | null;
  batch_id?: string | null;
  batch_size?: number | null;
  route_sequence?: number | null;
  items?: OrderItem[];
  delivery?: LatLng;
  eta_seconds?: number | null;
  eta_minutes?: number | null;
  eta_at?: string | null;
  distance_remaining_km?: number | null;
  estimated_prep_seconds?: number | null;
  promised_at?: string | null;
  created_at?: string;
  updated_at?: string;
  accepted_at?: string | null;
  ready_at?: string | null;
  assigned_at?: string | null;
  picked_up_at?: string | null;
  delivered_at?: string | null;
  cancelled_at?: string | null;
  cancel_reason?: string | null;
  surge_multiplier?: number;
  surge_level?: string;
  surge_fee?: number;
  total_with_surge?: number;
  rider_payout?: number;
  surge?: {
    multiplier: number;
    level: string;
    fee: number;
    total_with_surge: number;
    base_rider_payout: number;
    rider_payout: number;
    surge_bonus: number;
    supply_slots: number;
    demand_orders: number;
  };
}

export interface Offer {
  offer_id: string;
  order_id: string;
  status?: string;
  expires_at?: string;
  expires_in_seconds?: number;
  created_at?: string;
  distance_km?: number;
  batch_id?: string | null;
  batch_size?: number | null;
  route_sequence?: number | null;
  total?: number | null;
  surge_multiplier?: number;
  surge_level?: string;
  base_payout?: number;
  rider_payout?: number;
  surge_bonus?: number;
  restaurant_id?: string | null;
  order_status?: string | null;
  delivery?: LatLng | null;
}

export interface RiderStatus {
  id: string;
  name?: string;
  capacity: number;
  online: boolean;
  status?: string;
  last_seen?: string | null;
  offline_after_seconds?: number;
  active_orders: number;
  pending_offers: number;
  available_capacity: number;
  location?: { lat: number; lng: number; last_seen?: string; online?: boolean } | null;
}

export interface SurgeBase {
  enabled: boolean;
  multiplier: number;
  level: "NORMAL" | "ELEVATED" | "HIGH" | "EXTREME" | string;
  demand_orders: number;
  supply_slots: number;
  ratio: number | null;
  radius_km: number;
  window_seconds: number;
  max_multiplier: number;
  fee?: number;
  total_with_surge?: number;
  base_rider_payout?: number;
  rider_payout?: number;
  surge_bonus?: number;
  priority?: number;
}

export interface SurgeResponse extends SurgeBase {
  zone?: string;
  center?: LatLng;
  computed_at?: string;
  total?: number;
}

export interface DispatchStats {
  city_id?: string;
  generated_at?: string;
  features?: {
    surge?: { enabled: boolean; max_multiplier: number; window_seconds: number; radius_km: number };
    rate_limit?: { enabled: boolean };
  };
  orders: {
    total: number;
    by_status: Record<string, number>;
  };
  offers: { pending: number; accepted: number; expired: number; declined: number };
  queue: { pending_jobs: number; due_jobs: number };
  riders: { total: number; online: number };
  tracking_connections: { sse: number; ws: number };
}

export interface DelayRow {
  order_id: string;
  status: string;
  primary_reason: string;
  delay_reason?: string;
  label?: string;
  is_late: boolean;
  at_risk: boolean;
  severity: string;
  labels?: string[];
  explanation?: string;
  minutes_past_due?: number;
  eta_seconds?: number | null;
  promised_at?: string;
}

export interface DelaysResponse {
  generated_at?: string;
  total_orders?: number;
  flagged_orders?: number;
  summary?: {
    late: number;
    at_risk: number;
    on_track: number;
    by_reason?: Record<string, number>;
  };
  delays: Array<DelayRow & { classification?: unknown }>;
}

export interface CitySummary {
  city_id: string;
  generated_at?: string;
  orders: { total: number; ready_waiting: number; active: number };
  riders: { total: number; online: number };
  offers: { pending: number; accepted: number };
  queue: { pending_jobs: number; due_jobs: number };
  tracking_connections: { sse: number; ws: number };
  features: { surge_enabled: boolean; rate_limit_enabled: boolean };
}

export interface SupportAnswer {
  answer: string;
  intent?: string;
  order_id?: string;
  status?: string;
  payment_status?: string;
  eta_seconds?: number | null;
  eta_at?: string | null;
  delayed?: boolean;
  is_late?: boolean;
  at_risk?: boolean;
  grounded?: boolean;
  delay_reason?: string | null;
  delay_label?: string | null;
  tool_calls?: Array<{ tool: string; arguments?: Record<string, unknown>; result?: unknown }>;
}

export interface TrackingEvent {
  type: string;
  order_id: string;
  status?: OrderStatus | string;
  payment_status?: string;
  timestamp?: string;
  previous_status?: string;
  message?: string;
  order?: Order;
  location?: { lat: number; lng: number; rider_id?: string; last_seen?: string };
  rider_id?: string | null;
  eta_seconds?: number | null;
  distance_remaining_km?: number | null;
  [k: string]: unknown;
}

export interface ChatMessage {
  id: number;
  role: "user" | "assistant";
  text: string;
  createdAt: number;
  answer?: SupportAnswer;
  error?: boolean;
}

export interface Session {
  trackOrderId?: string;
  trackToken?: string;
  trackSource?: "demo-journey" | "lookup" | "console" | "shared";
  riderId?: string;
  riderToken?: string;
  riderName?: string;
  riderCapacity?: number;
  riderSpot?: LatLng;
  riderSource?: "manual" | "journey" | "batch" | "surge";
  updatedAt?: number;
}

export interface DemoLog {
  t: number;
  text: string;
  tone?: "info" | "success" | "warn" | "error" | "action";
}

export type DemoKind = "journey" | "surge" | "batch";

export interface DemoResult {
  orderId?: string;
  trackToken?: string;
  riderId?: string;
  riderToken?: string;
  extraOrderIds?: string[];
}

export interface DemoRun {
  id: number;
  kind: DemoKind;
  title: string;
  city: string;
  status: "running" | "done" | "error" | "cancelled";
  steps: string[];
  stepIndex: number;
  logs: DemoLog[];
  startedAt: number;
  finishedAt?: number;
  result?: DemoResult;
}
