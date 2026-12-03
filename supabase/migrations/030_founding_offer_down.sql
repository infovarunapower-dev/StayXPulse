-- ═══════════════════════════════════════════════════════════════════════════
--  030 DOWN — undo 030_founding_offer.sql
--
--  Turn the backend flag OFF first (FOUNDING_OFFER_ENABLED unset or not "true")
--  and redeploy, THEN run this. The code tolerates the columns being missing,
--  but setup orders created while the flag was on would lose their marker.
--
--  ⚠ Drops the founding_slots table (who is a founding hotel, locked prices).
--  Export it first if any row exists:
--    COPY (SELECT * FROM founding_slots) TO STDOUT WITH CSV HEADER;
--  Setup payments keep their payments row (product column dropped; the
--  payments.notes text still says "Done-for-you setup").
-- ═══════════════════════════════════════════════════════════════════════════

DROP TRIGGER  IF EXISTS payments_founding_slot ON payments;
DROP FUNCTION IF EXISTS payments_claim_founding_slot();
DROP FUNCTION IF EXISTS claim_founding_slot(text);
DROP TABLE    IF EXISTS founding_slots;

ALTER TABLE payments       DROP CONSTRAINT IF EXISTS payments_product_check;
ALTER TABLE payments       DROP COLUMN     IF EXISTS product;
ALTER TABLE payment_orders DROP CONSTRAINT IF EXISTS payment_orders_product_check;
ALTER TABLE payment_orders DROP COLUMN     IF EXISTS product;
ALTER TABLE payment_orders DROP COLUMN     IF EXISTS founding_eligible;
ALTER TABLE hotels         DROP CONSTRAINT IF EXISTS hotels_setup_status_check;
ALTER TABLE hotels         DROP COLUMN     IF EXISTS setup_included;
ALTER TABLE hotels         DROP COLUMN     IF EXISTS setup_status;
ALTER TABLE hotels         DROP COLUMN     IF EXISTS setup_requested_at;
-- trial_extended_at is kept on purpose: it is the record of which trials were
-- extended. Drop it by hand only if you are sure:
--   ALTER TABLE hotels DROP COLUMN IF EXISTS trial_extended_at;

NOTIFY pgrst, 'reload schema';
