-- 031 DOWN — only if the occupancy/audit feature must be removed entirely.
-- NOT needed for a normal rollback: switching hotels.occupancy_check_enabled off (or redeploying the old code)
-- is enough; the old code never reads these columns/tables. Dropping them DELETES the stored audit trail.
DROP TABLE IF EXISTS service_request_status_events;
DROP TABLE IF EXISTS food_order_status_events;
DROP TABLE IF EXISTS room_occupancy;
ALTER TABLE service_requests DROP COLUMN IF EXISTS guest_device, DROP COLUMN IF EXISTS requester_ua, DROP COLUMN IF EXISTS requester_ip;
ALTER TABLE food_orders DROP COLUMN IF EXISTS requester_ua, DROP COLUMN IF EXISTS requester_ip;
ALTER TABLE hotels DROP COLUMN IF EXISTS occupancy_check_enabled;
NOTIFY pgrst, 'reload schema';
