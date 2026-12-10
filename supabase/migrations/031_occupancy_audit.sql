-- ═══════════════════════════════════════════════════════════════════════════
--  031 — Room occupancy check + audit trail (2026-12-10, room 206 follow-up)
--
--  PURELY ADDITIVE. No existing row is changed. Every new switch defaults OFF.
--  The code (branch feat/occupancy-audit) works with or without this migration:
--  a missing column/table means "switch off" / "audit not stored".
--
--  1. hotels.occupancy_check_enabled  per-hotel switch, default false.
--  2. room_occupancy                  occupied rooms pushed by the hotel's PMS
--                                     (HMX → POST /api/integration/occupancy),
--                                     one row per hotel, replaced on each push.
--  3. food_orders / service_requests  requester_ip, requester_ua (+ guest_device
--                                     on service_requests): who placed it.
--  4. food_order_status_events,       one row per status change: staff (user,
--     service_request_status_events   app/web, sign-in time), integration key,
--                                     guest cancel; with IP + user agent.
--  New tables: RLS on, no policies (backend uses the service role only), same
--  as page_visits / integration_tokens / sge_outbox.
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE hotels
  ADD COLUMN IF NOT EXISTS occupancy_check_enabled boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS room_occupancy (
  hotel_id     uuid PRIMARY KEY REFERENCES hotels(id) ON DELETE CASCADE,
  rooms        jsonb NOT NULL DEFAULT '[]'::jsonb,   -- ["102","103",…]
  generated_at timestamptz,                          -- PMS clock (info only)
  received_at  timestamptz NOT NULL DEFAULT now(),   -- our clock: freshness is judged on this
  source       text
);
ALTER TABLE room_occupancy ENABLE ROW LEVEL SECURITY; -- backend service-role only

ALTER TABLE food_orders
  ADD COLUMN IF NOT EXISTS requester_ip text,
  ADD COLUMN IF NOT EXISTS requester_ua text;

ALTER TABLE service_requests
  ADD COLUMN IF NOT EXISTS requester_ip text,
  ADD COLUMN IF NOT EXISTS requester_ua text,
  ADD COLUMN IF NOT EXISTS guest_device text;

CREATE TABLE IF NOT EXISTS food_order_status_events (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id                uuid NOT NULL,      -- food_orders.id (no FK: an audit row must never block a delete/insert)
  hotel_id                uuid,
  from_status             text,
  to_status               text,
  actor_type              text NOT NULL,      -- staff | integration | guest | system
  user_id                 uuid,
  user_email              text,
  user_role               text,
  integration_token_label text,
  client                  text,               -- staff: app | web (from the request origin)
  session_iat             timestamptz,        -- staff: when that login session was issued
  guest_device            text,               -- guest: the phone's random id
  ip                      text,
  user_agent              text,
  created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS food_order_status_events_order_idx ON food_order_status_events (order_id, created_at);
CREATE INDEX IF NOT EXISTS food_order_status_events_hotel_idx ON food_order_status_events (hotel_id, created_at);
ALTER TABLE food_order_status_events ENABLE ROW LEVEL SECURITY; -- backend service-role only

CREATE TABLE IF NOT EXISTS service_request_status_events (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id              uuid NOT NULL,      -- service_requests.id
  hotel_id                uuid,
  from_status             text,
  to_status               text,
  actor_type              text NOT NULL,
  user_id                 uuid,
  user_email              text,
  user_role               text,
  integration_token_label text,
  client                  text,
  session_iat             timestamptz,
  guest_device            text,
  ip                      text,
  user_agent              text,
  created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS service_request_status_events_req_idx ON service_request_status_events (request_id, created_at);
CREATE INDEX IF NOT EXISTS service_request_status_events_hotel_idx ON service_request_status_events (hotel_id, created_at);
ALTER TABLE service_request_status_events ENABLE ROW LEVEL SECURITY; -- backend service-role only

NOTIFY pgrst, 'reload schema';
