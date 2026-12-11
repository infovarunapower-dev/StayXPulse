-- 032 DOWN — only if the switch must be removed entirely.
-- NOT needed for a normal rollback: switch-off (UPDATE hotels SET hmx_owns_food_status = false) or
-- redeploying the old code is enough; the old code never reads this column. Safe: no data but the switch is lost.
ALTER TABLE hotels DROP COLUMN IF EXISTS hmx_owns_food_status;
NOTIFY pgrst, 'reload schema';
