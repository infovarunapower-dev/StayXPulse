-- ═══════════════════════════════════════════════════════════════════════════
--  030 — Founding-hotel offer, done-for-you setup item, one-time trial extension
--
--  Owner decisions 2026-12-03 (Sharat):
--  • NO auto-renew anywhere. Plans are one-time payments (monthly / quarterly /
--    yearly). Nothing here stores a card, mandate or token.
--  • FOUNDING OFFER: the first 10 hotels that PAY YEARLY become "founding
--    hotels": their yearly price is locked while they stay subscribed, setup
--    (worth ₹1,999) is free, and they get a 30-day full refund (handled by hand
--    through Easebuzz; nothing here automates refunds).
--  • SETUP: a one-time ₹1,999 (GST-inclusive, like the plan prices) done-for-you
--    setup that monthly hotels can buy. Free with any yearly plan.
--  • TRIAL: 7 days, extended ONCE to 14 days (from signup) when the hotel has at
--    least 1 room QR and at least 5 menu items while the trial is still running.
--
--  Everything is behind the backend flag FOUNDING_OFFER_ENABLED (default off).
--  With the flag off the backend never sets founding_eligible or product='setup',
--  so the trigger below never does anything and the app behaves as before.
--
--  Idempotent (safe to re-run). Reversible: 030_founding_offer_down.sql.
--  Purely additive: new nullable/defaulted columns, one new table, one function,
--  one AFTER INSERT trigger on payments that can never fail the insert.
-- ═══════════════════════════════════════════════════════════════════════════

-- ── 1. Hotels: setup status + trial-extension guard ─────────────────────────
ALTER TABLE hotels
  ADD COLUMN IF NOT EXISTS setup_included     boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS setup_status       text,
  ADD COLUMN IF NOT EXISTS setup_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS trial_extended_at  timestamptz;
DO $$ BEGIN
  ALTER TABLE hotels ADD CONSTRAINT hotels_setup_status_check
    CHECK (setup_status IS NULL OR setup_status IN ('requested', 'in_progress', 'done'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ── 2. Orders + payments: product marker (txnid prefix stays SXP, so the ────
--       webhook dispatcher keeps routing every SXP payment to the same URL)
ALTER TABLE payment_orders
  ADD COLUMN IF NOT EXISTS product           text    NOT NULL DEFAULT 'plan',
  ADD COLUMN IF NOT EXISTS founding_eligible boolean NOT NULL DEFAULT false;
DO $$ BEGIN
  ALTER TABLE payment_orders ADD CONSTRAINT payment_orders_product_check CHECK (product IN ('plan', 'setup'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS product text NOT NULL DEFAULT 'plan';
DO $$ BEGIN
  ALTER TABLE payments ADD CONSTRAINT payments_product_check CHECK (product IN ('plan', 'setup'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ── 3. Founding slots: at most 10 live rows, ever ───────────────────────────
-- slot_no 1..10 (CHECK) and unique among live rows (partial unique index), so
-- the table itself cannot hold an 11th live founding hotel. A slot is released
-- only by hand (released_at), e.g. after a 30-day refund.
CREATE TABLE IF NOT EXISTS founding_slots (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  slot_no        integer NOT NULL CHECK (slot_no BETWEEN 1 AND 10),
  hotel_id       uuid NOT NULL REFERENCES hotels(id) ON DELETE CASCADE,
  plan_id        uuid NOT NULL REFERENCES plans(id),
  txnid          text NOT NULL UNIQUE,          -- the yearly payment that won the slot
  locked_price   integer NOT NULL CHECK (locked_price >= 0),   -- INR, GST-inclusive, what they paid per year
  setup_included boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  released_at    timestamptz,
  release_reason text
);
CREATE UNIQUE INDEX IF NOT EXISTS founding_slots_live_slot  ON founding_slots (slot_no)  WHERE released_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS founding_slots_live_hotel ON founding_slots (hotel_id) WHERE released_at IS NULL;
ALTER TABLE founding_slots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON founding_slots FROM anon, authenticated;

-- ── 4. Atomic, idempotent claim (per payment txnid) ─────────────────────────
-- Returns the slot number, or NULL when the order is not eligible / all 10 are
-- taken. Serialised by a transaction-scoped advisory lock, so two payments that
-- finish at the same moment can never both take slot 10.
CREATE OR REPLACE FUNCTION claim_founding_slot(p_txnid text)
RETURNS integer
LANGUAGE plpgsql
AS $fn$
DECLARE
  o      record;
  n      integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('sxp_founding_slots'));

  -- Idempotent per txnid: the callback, the webhook and reconcile all land here.
  SELECT slot_no INTO n FROM founding_slots WHERE txnid = p_txnid;
  IF FOUND THEN RETURN n; END IF;

  SELECT po.hotel_id, po.plan_id, po.cycle, po.amount, po.product, po.founding_eligible
    INTO o FROM payment_orders po WHERE po.txnid = p_txnid;
  IF NOT FOUND OR NOT o.founding_eligible OR o.product <> 'plan' OR o.cycle <> 'yearly' THEN
    RETURN NULL;
  END IF;

  -- Free setup comes with every yearly plan bought while the offer is on,
  -- founding slot or not.
  UPDATE hotels
     SET setup_included     = true,
         setup_status       = COALESCE(setup_status, 'requested'),
         setup_requested_at = COALESCE(setup_requested_at, now())
   WHERE id = o.hotel_id;

  -- A hotel holds at most one live slot (a second yearly payment is a renewal).
  SELECT slot_no INTO n FROM founding_slots WHERE hotel_id = o.hotel_id AND released_at IS NULL;
  IF FOUND THEN RETURN n; END IF;

  SELECT s INTO n FROM generate_series(1, 10) s
   WHERE NOT EXISTS (SELECT 1 FROM founding_slots f WHERE f.slot_no = s AND f.released_at IS NULL)
   ORDER BY s LIMIT 1;
  IF n IS NULL THEN RETURN NULL; END IF;   -- all 10 taken

  INSERT INTO founding_slots (slot_no, hotel_id, plan_id, txnid, locked_price)
  VALUES (n, o.hotel_id, o.plan_id, p_txnid, o.amount);
  RETURN n;
END
$fn$;
REVOKE ALL ON FUNCTION claim_founding_slot(text) FROM PUBLIC, anon, authenticated;

-- ── 5. Same transaction as the activation claim ─────────────────────────────
-- activateSubscription's payments INSERT is the atomic "this payment is
-- activated" claim (UNIQUE payment_id). Running the slot claim in an AFTER
-- INSERT trigger puts it in that same transaction. It can never fail the
-- payment: any error is downgraded to a WARNING and the payment row commits.
CREATE OR REPLACE FUNCTION payments_claim_founding_slot()
RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF NEW.txnid IS NOT NULL AND COALESCE(NEW.product, 'plan') = 'plan' THEN
    BEGIN
      PERFORM claim_founding_slot(NEW.txnid);
    EXCEPTION WHEN others THEN
      RAISE WARNING 'founding slot claim skipped for %: %', NEW.txnid, SQLERRM;
    END;
  END IF;
  RETURN NULL;
END
$fn$;

DROP TRIGGER IF EXISTS payments_founding_slot ON payments;
CREATE TRIGGER payments_founding_slot
  AFTER INSERT ON payments
  FOR EACH ROW EXECUTE FUNCTION payments_claim_founding_slot();

NOTIFY pgrst, 'reload schema';

-- ── 6. Verify ───────────────────────────────────────────────────────────────
SELECT
  (SELECT count(*) FROM information_schema.columns WHERE table_name = 'hotels'         AND column_name IN ('setup_included','setup_status','setup_requested_at','trial_extended_at')) AS hotels_cols_4,
  (SELECT count(*) FROM information_schema.columns WHERE table_name = 'payment_orders' AND column_name IN ('product','founding_eligible')) AS orders_cols_2,
  (SELECT count(*) FROM information_schema.columns WHERE table_name = 'payments'       AND column_name = 'product') AS payments_cols_1,
  (SELECT count(*) FROM founding_slots WHERE released_at IS NULL) AS founding_live,
  (SELECT count(*) FROM pg_trigger WHERE tgname = 'payments_founding_slot') AS trigger_1;
