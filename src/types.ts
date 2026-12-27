export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: string;
  total: number;
  currency: string;
  payment_status: string;
  paid_amount: number | null;
  payment_id: string | null;
  idempotency_key: string;
  request_hash: string;
  items_json: string;
  delivery_lat: number;
  delivery_lng: number;
  rider_id: string | null;
  batch_id: string | null;
  batch_size: number | null;
  route_sequence: number | null;
  estimated_prep_seconds: number;
  promised_at: number;
  created_at: number;
  updated_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  cancel_reason: string | null;
  eta_seconds: number | null;
  eta_updated_at: number | null;
  distance_remaining_km: number | null;
  dispatch_rounds: number;
  surge_multiplier: number;
  surge_fee: number;
  rider_payout: number;
  surge_level: string;
  surge_supply: number;
  surge_demand: number;
}

export interface RiderRow {
  id: string;
  name: string;
  capacity: number;
  created_at: number;
}

export interface RiderLocationRow {
  rider_id: string;
  lat: number;
  lng: number;
  geo_cell: string;
  last_seen: number;
}

export interface RestaurantRow {
  id: string;
  name: string;
  lat: number;
  lng: number;
  created_at: number;
}

export interface CustomerRow {
  id: string;
  name: string;
  lat: number;
  lng: number;
  created_at: number;
}

export interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: string;
  distance_km: number;
  created_at: number;
  expires_at: number;
  responded_at: number | null;
  batch_id: string | null;
  batch_size: number;
  route_sequence: number;
  surge_multiplier: number;
  base_payout: number;
  rider_payout: number;
  surge_bonus: number;
}

export interface JobRow {
  id: number;
  type: string;
  order_id: string;
  available_at: number;
  attempts: number;
  priority: number;
  created_at: number;
}

export interface PaymentRow {
  event_id: string;
  order_id: string;
  amount: number;
  type: string;
  payload_hash: string;
  received_at: number;
  outcome: string;
}

export interface CandidateRider {
  seq: number;
  rider_id: string;
  capacity: number;
  lat: number;
  lng: number;
  last_seen: number;
  distance_km: number;
  active_count: number;
  pending_count: number;
  free_slots: number;
}

export interface TrackClient {
  id: string;
  orderId: string;
  userId: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
  closed: boolean;
}

export interface WsClient {
  id: string;
  orderId: string;
  userId: string;
  ws: WebSocket;
  closed: boolean;
}
