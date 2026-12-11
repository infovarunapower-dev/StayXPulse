-- ═══════════════════════════════════════════════════════════════════════════
--  032 — HMX owns FOOD order status (2026-12-11, owner approved 13:27 IST)
--
--  PURELY ADDITIVE. One new per-hotel switch, default OFF for every hotel.
--  Old code never reads it. New code treats a missing column as "off".
--
--  hotels.hmx_owns_food_status  ON → hotel staff can no longer change a FOOD
--      order's status in StayXPulse (room + restaurant-table orders); the
--      status comes only from HMX (POST /api/integration/food-orders/:id/status,
--      HMX key). Guest self-cancel while pending is unchanged. Service requests
--      are unchanged. The lock lifts by itself when the hotel's live HMX key
--      has not been used for 15 minutes (HMX down) — see utils/hmxFoodLock.js.
--
--  ADD COLUMN … NOT NULL DEFAULT false is metadata-only (no table rewrite).
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE hotels
  ADD COLUMN IF NOT EXISTS hmx_owns_food_status boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN hotels.hmx_owns_food_status IS
  'ON: food order status is set only by HMX (integration key); staff status changes refused (409 STATUS_MANAGED_BY_HMX). Default off.';

NOTIFY pgrst, 'reload schema';
