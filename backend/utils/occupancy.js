// ─────────────────────────────────────────────────────────────────────────────
//  Room occupancy gate for room QR orders and service requests (2026-12-10).
//
//  Why: a room QR is a permanent link. Anyone who once had it (a past guest, a
//  photo of the sticker) could order food to an EMPTY room (room 206, SX-692039).
//
//  How: the hotel's PMS (HMX) pushes the set of occupied rooms to
//  POST /api/integration/occupancy (live key) every minute and right after a
//  check-in / check-out / room move / extension. It is stored in
//  room_occupancy (one row per hotel). StayXPulse refuses a room QR order or
//  service request ONLY when ALL of these hold:
//    • the hotel's switch hotels.occupancy_check_enabled is ON (default OFF),
//    • the QR is a ROOM QR (restaurant-table QRs are never affected),
//    • the occupancy data was received within the last 15 minutes,
//    • that set is not empty (empty = treated as "no data"),
//    • and the room is not in it.
//  Anything else — switch off, no data, stale data, a database error, a missing
//  column/table — means "allow", exactly as before (fail-open: a real guest is
//  never blocked because a sync broke).
// ─────────────────────────────────────────────────────────────────────────────
const supabase = require('./supabase');

const FRESH_MS = 15 * 60 * 1000;

const ROOM_NOT_OCCUPIED = 'ROOM_NOT_OCCUPIED';
const MSG_ORDER   = 'Please contact reception to place an order.';
const MSG_SERVICE = 'Please contact reception for room service requests.';

// "102", " 102 ", "102 " → "102"; case and inner spaces folded.
const normRoom = (v) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Pure decision (no I/O). Returns { allowed, reason }.
 *   enabled   hotels.occupancy_check_enabled (anything but true = off)
 *   roomKind  'room' | 'restaurant' (rooms.kind; missing = room)
 *   roomNumber the QR's room number
 *   sync      { rooms: string[], received_at: ISO } | null
 *   now       ms (tests)
 */
function decideOccupancy({ enabled, roomKind, roomNumber, sync, now = Date.now() }) {
  if (enabled !== true) return { allowed: true, reason: 'off' };
  if (roomKind === 'restaurant') return { allowed: true, reason: 'restaurant' };
  if (!sync || !sync.received_at) return { allowed: true, reason: 'no_data' };
  const at = new Date(sync.received_at).getTime();
  if (!Number.isFinite(at) || now - at > FRESH_MS || at - now > 5 * 60 * 1000) return { allowed: true, reason: 'stale' };
  const rooms = Array.isArray(sync.rooms) ? sync.rooms.map(normRoom).filter(Boolean) : [];
  if (!rooms.length) return { allowed: true, reason: 'empty' };
  const me = normRoom(roomNumber);
  if (!me) return { allowed: true, reason: 'no_room' };
  return rooms.includes(me) ? { allowed: true, reason: 'occupied' } : { allowed: false, reason: 'not_occupied' };
}

/**
 * Read the switch (when not already known) and, only if it is ON, the hotel's
 * last occupancy push. Never throws; any error ⇒ allowed.
 *   room     rooms row (hotel_id, number, kind)
 *   enabled  pass hotels.occupancy_check_enabled when the caller already has
 *            the hotel row (GET guest page); undefined ⇒ read it here.
 */
async function occupancyGate(room, enabled) {
  try {
    if (!room || room.kind === 'restaurant') return { allowed: true, reason: 'restaurant' };
    let on = enabled;
    if (on === undefined) {
      const { data, error } = await supabase.from('hotels').select('occupancy_check_enabled').eq('id', room.hotel_id).maybeSingle();
      if (error || !data) return { allowed: true, reason: 'off' };   // column absent (migration not run) ⇒ off
      on = data.occupancy_check_enabled;
    }
    if (on !== true) return { allowed: true, reason: 'off' };
    const { data: sync, error: sErr } = await supabase.from('room_occupancy')
      .select('rooms, received_at').eq('hotel_id', room.hotel_id).maybeSingle();
    if (sErr) return { allowed: true, reason: 'no_data' };
    return decideOccupancy({ enabled: true, roomKind: room.kind, roomNumber: room.number, sync });
  } catch (_) {
    return { allowed: true, reason: 'error' };
  }
}

module.exports = { decideOccupancy, occupancyGate, normRoom, FRESH_MS, ROOM_NOT_OCCUPIED, MSG_ORDER, MSG_SERVICE };
