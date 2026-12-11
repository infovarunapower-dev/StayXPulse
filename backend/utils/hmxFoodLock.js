// ─────────────────────────────────────────────────────────────────────────────
//  HMX owns FOOD order status (migration 032, owner 2026-12-11).
//
//  Per-hotel switch hotels.hmx_owns_food_status. When it is ON and HMX is
//  alive, hotel STAFF cannot change a food order's status here (room and
//  restaurant-table orders alike: HMX sends both — KOT printed → preparing,
//  checked out → delivered, cancelled on the POS → cancelled). The status then
//  comes only through POST /api/integration/food-orders/:id/status (HMX key).
//
//  Not affected: the guest's own cancel while pending, the HMX key route,
//  service requests (room service / cleaning / cab / …), alerts and reminders.
//
//  FAIL-OPEN: "HMX alive" = the hotel's active LIVE integration key was used in
//  the last 15 minutes (integration_tokens.last_used_at; HMX polls every ~10 s
//  and the key's last_used_at is refreshed at most once a minute, so it is
//  normally ≤ ~70 s old). HMX down / link switched off / key retired for more
//  than 15 minutes → the lock lifts by itself and staff update status here as
//  before. Any read error → unlocked (behaviour as before the switch existed).
//  Switch OFF (every hotel by default) → no database call at all.
// ─────────────────────────────────────────────────────────────────────────────
const supabase = require('./supabase');

const HMX_FRESH_MS = 15 * 60 * 1000;
const CODE = 'STATUS_MANAGED_BY_HMX';
const MESSAGE = 'Status is managed in HMX. Food order status updates come from HMX (KOT printed → Preparing, checked out → Delivered, cancelled on the POS → Cancelled).';

// Pure decision (tested directly).
function decideFoodLock({ enabled, lastSeen, now = Date.now() }) {
  if (enabled !== true) return { locked: false, reason: 'off' };
  const t = lastSeen ? Date.parse(lastSeen) : NaN;
  if (!Number.isFinite(t)) return { locked: false, reason: 'hmx_not_seen' };
  if (now - t > HMX_FRESH_MS) return { locked: false, reason: 'hmx_quiet' };
  return { locked: true, reason: 'hmx' };
}

// hotel = the hotel row (req.user.hotel, loaded with select('*') by protect).
async function foodStatusLock(hotel, now = Date.now()) {
  if (!hotel || hotel.hmx_owns_food_status !== true) return { locked: false, reason: 'off', lastSeen: null };
  try {
    const { data, error } = await supabase.from('integration_tokens')
      .select('last_used_at')
      .eq('hotel_id', hotel.id).eq('mode', 'live').eq('is_active', true);
    if (error) return { locked: false, reason: 'error', lastSeen: null };
    let lastSeen = null;
    for (const k of data || []) {
      if (k.last_used_at && (!lastSeen || Date.parse(k.last_used_at) > Date.parse(lastSeen))) lastSeen = k.last_used_at;
    }
    return { ...decideFoodLock({ enabled: true, lastSeen, now }), lastSeen };
  } catch (_) {
    return { locked: false, reason: 'error', lastSeen: null };
  }
}

module.exports = { foodStatusLock, decideFoodLock, HMX_FRESH_MS, CODE, MESSAGE };
