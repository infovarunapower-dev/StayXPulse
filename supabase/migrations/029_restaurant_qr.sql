-- ═══════════════════════════════════════════════════════════════════════════
--  029 — Restaurant QR
--
--  A hotel adds its restaurant TABLES (QR Management → Restaurant QR), the
--  same way it adds rooms: each table gets its own QR. A table is a row in
--  `rooms` with kind = 'restaurant', outlet_name = the restaurant's name and
--  table_no = the table number / name the hotel uses (e.g. "T4", "Pool 1");
--  `number` holds "<restaurant> · Table <table>" so it stays unique per hotel.
--  Room QRs keep kind = 'room' (every existing row gets it from the default).
--
--  Orders placed from it are marked on food_orders:
--  • order_type   'room' | 'restaurant'
--  • outlet_name  the restaurant's name at the time of the order
--  • table_no     the table the QR belongs to
--  • guest_device a random id kept in the guest's browser: one table serves
--                 many parties a day, so "My Orders" and Cancel show only the
--                 orders placed from that phone.
--
--  Purely additive. Room QRs, room orders and the HMX feed work as before.
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE rooms
  ADD COLUMN IF NOT EXISTS kind        text NOT NULL DEFAULT 'room',
  ADD COLUMN IF NOT EXISTS outlet_name text,
  ADD COLUMN IF NOT EXISTS table_no    text;
DO $$ BEGIN
  ALTER TABLE rooms ADD CONSTRAINT rooms_kind_check CHECK (kind IN ('room', 'restaurant'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE food_orders
  ADD COLUMN IF NOT EXISTS order_type   text NOT NULL DEFAULT 'room',
  ADD COLUMN IF NOT EXISTS outlet_name  text,
  ADD COLUMN IF NOT EXISTS table_no     text,
  ADD COLUMN IF NOT EXISTS guest_device text;
DO $$ BEGIN
  ALTER TABLE food_orders ADD CONSTRAINT food_orders_order_type_check CHECK (order_type IN ('room', 'restaurant'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS food_orders_device_idx ON food_orders (room_id, guest_device) WHERE guest_device IS NOT NULL;

NOTIFY pgrst, 'reload schema';
