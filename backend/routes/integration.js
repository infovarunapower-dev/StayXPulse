// ─────────────────────────────────────────────────────────────────────────────
//  POS integration — feed for a hotel's own PMS/POS.
//    GET /api/integration/food-orders?since=<ISO>&limit=   (Bearer token)
//    POST /api/integration/food-orders/:id/status          (Bearer token)
//        body { status: 'preparing' | 'delivered' | 'cancelled' } — the POS
//        tells us how far the order is (HMX: KOT printed → preparing,
//        checked out → delivered, cancelled on the POS → cancelled)
//        For a hotel with hotels.hmx_owns_food_status ON this is the ONLY way
//        a food order's status changes (besides the guest's own cancel while
//        pending): staff changes are refused (utils/hmxFoodLock.js).
//    GET /api/integration/menu                             (Bearer token)
//    POST /api/integration/menu/items                      (Bearer token, LIVE key)
//        body { items: [{ item_id, name, category, price, veg, available,
//        description, sort_order }] } — HMX keeps the menu: a dish added or
//        changed in HMX is written here under the SAME id, so room QR order
//        lines point straight at the HMX dish. A dish removed in HMX arrives
//        as available:false (never deleted: old orders still point at it).
//    GET /api/integration/connection                       (Bearer token)
//        → hotel name, key mode, room list, menu count (HMX "Test connection")
//    POST /api/integration/occupancy                       (Bearer token, LIVE key)
//        body { rooms: ["102","103",…], generated_at } — the rooms that are
//        occupied right now in the PMS. Stored per hotel (room_occupancy); used
//        by the room-QR occupancy check (utils/occupancy.js) ONLY when the
//        hotel's switch hotels.occupancy_check_enabled is on.
//
//  Token (integration_tokens) maps to one hotel + a mode:
//    • live  → real orders only (TEST-marked orders skipped)
//    • test  → only TEST-marked orders
//  Writes: that status change, on the key's own hotel's orders, only forward
//  (never undoes delivered, never touches a cancelled order); and the menu
//  write above, only on the key's own hotel's dishes (an id that belongs to
//  another hotel is refused). Hotel-scoped, isolated.
// ─────────────────────────────────────────────────────────────────────────────
const express  = require('express');
const router   = express.Router();
const supabase = require('../utils/supabase');
const { findKey, touchKey } = require('../utils/integrationKeys');
const { logStatusEvent } = require('../utils/audit');

// Bearer key → { hotelId, mode }. Attaches to req. 401 otherwise.
// Keys are looked up by their hash (utils/integrationKeys) and "last used" is
// recorded for the hotel's Integrations → HMX status line.
async function tokenAuth(req, res, next) {
  try {
    const h = req.headers.authorization || '';
    const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!tok) return res.status(401).json({ error: 'unauthorized' });
    const k = await findKey(tok);
    if (!k) return res.status(401).json({ error: 'unauthorized' });
    req.posKeyId = k.id;
    req.posHotelId = k.hotelId;
    req.posMode = k.mode;
    req.posKeyLast4 = tok.slice(-4);
    touchKey(k);
    next();
  } catch (e) { res.status(401).json({ error: 'unauthorized' }); }
}

// Stable short code from the order UUID (e.g. SX-012345). Deterministic — the
// same order always yields the same code.
const shortCode = (id) => 'SX-' + (parseInt(String(id).replace(/-/g, '').slice(0, 8), 16) % 1000000).toString().padStart(6, '0');

// A guest note marks a test order only when "TEST" appears as a whole word.
const isTestNote = (note) => /\btest\b/i.test(note || '');

const clampLimit = (v, def = 100, max = 500) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : def;
};

// ── Orders feed ───────────────────────────────────────────────────────────────
router.get('/food-orders', tokenAuth, async (req, res) => {
  try {
    const since = req.query.since ? new Date(req.query.since) : null;
    const sinceIso = since && !isNaN(since.getTime()) ? since.toISOString() : null;
    const limit = clampLimit(req.query.limit);

    // An order's place in the feed is COALESCE(updated_at, created_at). PostgREST
    // cannot sort by that, so read the two kinds separately, each sorted and
    // capped at the same size, then merge: the first `scanCap` rows of the merge
    // are exactly the first `scanCap` rows overall. (Before, the rows were capped
    // BEFORE sorting, so with many changes at once an order could be skipped.)
    const scanCap = limit * 2; // headroom for the live/test filter
    // order_type / outlet_name / table_no: Restaurant QR orders (migration 029)
    const COLS = 'id, room_number, items, total_amount, guest_note, status, created_at, updated_at, order_type, outlet_name, table_no';
    let fresh = supabase.from('food_orders').select(COLS).eq('hotel_id', req.posHotelId).is('updated_at', null);
    let changed = supabase.from('food_orders').select(COLS).eq('hotel_id', req.posHotelId).not('updated_at', 'is', null);
    if (sinceIso) { fresh = fresh.gt('created_at', sinceIso); changed = changed.gt('updated_at', sinceIso); }
    const [a, b] = await Promise.all([
      fresh.order('created_at', { ascending: true }).order('id', { ascending: true }).limit(scanCap),
      changed.order('updated_at', { ascending: true }).order('id', { ascending: true }).limit(scanCap),
    ]);
    if (a.error) throw a.error;
    if (b.error) throw b.error;
    const effTime = (o) => o.updated_at || o.created_at;
    const scanned = [...(a.data || []), ...(b.data || [])]
      .sort((x, y) => new Date(effTime(x)) - new Date(effTime(y)))
      .slice(0, scanCap);
    const truncated = (a.data || []).length >= scanCap || (b.data || []).length >= scanCap;

    // veg flag per line comes from the current menu.
    const { data: menu } = await supabase.from('food_items').select('id, is_veg').eq('hotel_id', req.posHotelId);
    const vegById = new Map((menu || []).map(m => [m.id, !!m.is_veg]));

    let orders = scanned
      .map(o => ({ ...o, _is_test: isTestNote(o.guest_note), _eff: effTime(o) }))
      .filter(o => (req.posMode === 'test' ? o._is_test : !o._is_test));
    // More waiting when the reads were full or the filter left more than a page.
    const hasMore = truncated || orders.length > limit;
    orders = orders.slice(0, limit);
    // The cursor moves to the last row handed out. When this page is full, rows
    // the live/test filter dropped after it are read again next page (harmless).
    // When the page is not full, it moves past everything scanned, so a feed full
    // of the other kind of order cannot stall the cursor.
    const lastScanned = scanned.length ? effTime(scanned[scanned.length - 1]) : null;
    const cursorRow = orders.length >= limit ? orders[orders.length - 1]._eff : lastScanned;

    const shaped = orders.map(o => {
      const total = Number(o.total_amount) || 0;
      return {
        id: o.id,
        order_number: shortCode(o.id),
        // 'room' (room QR, matched to the guest in that room) | 'restaurant'
        // (restaurant table QR: room_number is NOT a room; outlet_name +
        // table_no say which restaurant table ordered)
        order_type: o.order_type === 'restaurant' ? 'restaurant' : 'room',
        outlet_name: o.order_type === 'restaurant' ? (o.outlet_name || o.room_number || null) : null,
        table_no: o.order_type === 'restaurant' ? (o.table_no || null) : null,
        room_number: o.room_number,
        guest_name: null,
        guest_phone: null,
        status: o.status || 'pending',
        is_test: o._is_test,
        items: (Array.isArray(o.items) ? o.items : []).map(it => ({
          item_id: it.foodItem || null,
          name: it.name,
          qty: it.quantity,
          price: Number(it.price) || 0,
          veg: vegById.has(it.foodItem) ? vegById.get(it.foodItem) : null,
          note: null,
        })),
        guest_note: o.guest_note || null,
        subtotal: total,
        tax_amount: 0,
        prices_include_tax: true,
        total_amount: total,
        payment_status: 'unpaid',
        paid_amount: 0,
        payment_mode: null,
        payment_reference: null,
        created_at: o.created_at,
        updated_at: o._eff,
      };
    });

    const next_since = cursorRow ? new Date(cursorRow).toISOString() : (sinceIso || new Date(0).toISOString());
    res.set('Cache-Control', 'no-store');
    res.json({ orders: shaped, next_since, has_more: hasMore });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Order status from the POS ───────────────────────────────────────────────────
const POS_STATUSES = ['preparing', 'delivered', 'cancelled'];
const STATUS_RANK = { pending: 0, preparing: 1, delivered: 2 };
router.post('/food-orders/:id/status', tokenAuth, async (req, res) => {
  try {
    const want = String((req.body && req.body.status) || '').toLowerCase();
    if (!POS_STATUSES.includes(want)) return res.status(400).json({ error: 'status must be preparing, delivered or cancelled' });
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(404).json({ error: 'not found' });
    const { data: o, error } = await supabase.from('food_orders').select('id, status, guest_note')
      .eq('id', req.params.id).eq('hotel_id', req.posHotelId).maybeSingle();
    if (error) throw error;
    // a live key only touches real orders, a test key only TEST-marked ones (same rule as the feed)
    if (!o || (req.posMode === 'test') !== isTestNote(o.guest_note)) return res.status(404).json({ error: 'not found' });
    const cur = (o.status || 'pending').toLowerCase();
    const forward = cur !== 'cancelled' && (want === 'cancelled' ? cur !== 'delivered' : (STATUS_RANK[cur] ?? 0) < STATUS_RANK[want]);
    if (!forward) return res.json({ ok: true, changed: false, status: cur });
    const guard = o.status == null ? 'is' : 'eq';   // only if nobody changed it meanwhile
    const { data: upd, error: uErr } = await supabase.from('food_orders')
      .update({ status: want, updated_at: new Date().toISOString() })
      .eq('id', o.id).eq('hotel_id', req.posHotelId)[guard]('status', o.status).select('status').maybeSingle();
    if (uErr) throw uErr;
    if (upd) {
      await logStatusEvent(req, 'food', { id: o.id, hotelId: req.posHotelId, from: cur, to: upd.status,
        actor: { type: 'integration', integration: `${req.posMode} key …${req.posKeyLast4} (${req.posKeyId})` } });
    }
    res.json({ ok: true, changed: !!upd, status: upd ? upd.status : cur });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Menu feed ─────────────────────────────────────────────────────────────────
router.get('/menu', tokenAuth, async (req, res) => {
  try {
    const { data: items, error } = await supabase.from('food_items')
      .select('id, name, category, price, is_veg, is_available, description, sort_order')
      .eq('hotel_id', req.posHotelId)
      .order('category', { ascending: true }).order('sort_order', { ascending: true });
    if (error) throw error;

    const shaped = (items || []).map(i => ({
      item_id: i.id,
      name: i.name,
      category: i.category || null,
      price: Number(i.price) || 0,
      veg: !!i.is_veg,
      available: i.is_available !== false,
      description: i.description || null,
      sort_order: i.sort_order ?? null,
      updated_at: null, // full menu is polled; per-item change time can be added later
    }));

    res.set('Cache-Control', 'no-store');
    res.json({ items: shaped, prices_include_tax: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Menu write (HMX is the menu's home) ───────────────────────────────────────
// Only the fields HMX owns are written; Russian names, emoji and anything else
// set here stay as they are. New dishes get HMX's id.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.post('/menu/items', tokenAuth, async (req, res) => {
  try {
    if (req.posMode !== 'live') return res.status(403).json({ error: 'the menu is changed with the live key only' });
    const list = Array.isArray(req.body && req.body.items) ? req.body.items : null;
    if (!list || !list.length) return res.status(400).json({ error: 'items[] required' });
    if (list.length > 300) return res.status(400).json({ error: 'at most 300 items per call' });
    const rejected = [];
    const rows = [];
    const seen = new Set();
    for (const i of list) {
      const id = String((i && i.item_id) || '');
      const name = String((i && i.name) || '').trim();
      const category = String((i && i.category) || '').trim() || 'Other';
      const price = Number(i && i.price);
      if (!UUID_RE.test(id)) { rejected.push({ item_id: id, error: 'item_id must be a uuid' }); continue; }
      if (seen.has(id)) { rejected.push({ item_id: id, error: 'sent twice' }); continue; }
      if (!name) { rejected.push({ item_id: id, error: 'name required' }); continue; }
      if (!Number.isFinite(price) || price < 0) { rejected.push({ item_id: id, error: 'price must be 0 or more' }); continue; }
      seen.add(id);
      rows.push({
        id, hotel_id: req.posHotelId, name: name.slice(0, 200), category: category.slice(0, 120), price,
        is_veg: i.veg !== false, is_available: i.available !== false,
        description: i.description == null ? '' : String(i.description).slice(0, 1000),
        sort_order: Number.isFinite(Number(i.sort_order)) ? Math.trunc(Number(i.sort_order)) : 0,
      });
    }
    // an id already used by ANOTHER hotel is never touched
    let ok = rows;
    if (rows.length) {
      const { data: have, error } = await supabase.from('food_items').select('id, hotel_id').in('id', rows.map(r => r.id));
      if (error) throw error;
      const foreign = new Set((have || []).filter(h => h.hotel_id !== req.posHotelId).map(h => h.id));
      ok = rows.filter(r => { if (foreign.has(r.id)) { rejected.push({ item_id: r.id, error: 'id belongs to another hotel' }); return false; } return true; });
    }
    if (ok.length) {
      const { error: upErr } = await supabase.from('food_items').upsert(ok, { onConflict: 'id' });
      if (upErr) throw upErr;
    }
    res.json({ ok: true, saved: ok.map(r => r.id), rejected });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Occupied rooms from the PMS (room-QR occupancy check) ──────────────────────
// Live key only (a test key must never decide whether real guests can order).
// The whole set is replaced on every push; the time we RECEIVED it is what the
// check uses for freshness (15 min), so a PMS clock that is off does not matter.
// Writing this never changes ordering by itself: the check runs only for a
// hotel whose occupancy_check_enabled switch is on.
router.post('/occupancy', tokenAuth, async (req, res) => {
  try {
    if (req.posMode !== 'live') return res.status(403).json({ error: 'occupancy is sent with the live key only' });
    const list = req.body && req.body.rooms;
    if (!Array.isArray(list)) return res.status(400).json({ error: 'rooms[] required' });
    if (list.length > 2000) return res.status(400).json({ error: 'at most 2000 rooms' });
    const rooms = [...new Set(list.map(r => String(r == null ? '' : r).trim()).filter(r => r && r.length <= 60))]
      .sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
    const gen = req.body.generated_at ? new Date(req.body.generated_at) : null;
    const row = {
      hotel_id: req.posHotelId,
      rooms,
      generated_at: gen && !isNaN(gen.getTime()) ? gen.toISOString() : null,
      received_at: new Date().toISOString(),
      source: 'hmx',
    };
    const { error } = await supabase.from('room_occupancy').upsert(row, { onConflict: 'hotel_id' });
    if (error) {
      // table not created yet (migration not run): say so, nothing else is affected
      if (['42P01', 'PGRST205', '42703', 'PGRST204'].includes(error.code)) return res.status(503).json({ error: 'occupancy not set up yet' });
      throw error;
    }
    // Which of these rooms StayXPulse knows (HMX can show a mismatch).
    const { data: known } = await supabase.from('rooms').select('number, kind, is_active').eq('hotel_id', req.posHotelId);
    const have = new Set((known || []).filter(r => r.kind !== 'restaurant' && r.is_active !== false).map(r => String(r.number || '').trim().toLowerCase()));
    const unknown = rooms.filter(r => !have.has(r.toLowerCase()));
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, rooms: rooms.length, unknown, received_at: row.received_at });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Connection check ──────────────────────────────────────────────────────────
// What HMX shows on "Test connection": which hotel this key opens, whether it
// is the live or test feed, the room numbers (an order is tied to a bill by its
// room number, so HMX compares them with its own) and the menu size.
router.get('/connection', tokenAuth, async (req, res) => {
  try {
    const [{ data: hotel, error: hErr }, { data: rooms, error: rErr }, { count: menuItems, error: mErr }] = await Promise.all([
      supabase.from('hotels').select('id, hotel_name').eq('id', req.posHotelId).maybeSingle(),
      supabase.from('rooms').select('number, type, floor, is_active, kind, outlet_name, table_no').eq('hotel_id', req.posHotelId),
      supabase.from('food_items').select('id', { count: 'exact', head: true }).eq('hotel_id', req.posHotelId),
    ]);
    if (hErr) throw hErr;
    if (rErr) throw rErr;
    if (mErr) throw mErr;
    // Restaurant table QRs: HMX checks each table exists on its POS (an order lands on the table of that name)
    const restaurant_tables = (rooms || []).filter(r => r.kind === 'restaurant' && r.is_active !== false && r.table_no)
      .map(r => ({ restaurant: r.outlet_name || null, table: String(r.table_no).trim() }));
    const list = (rooms || [])
      .filter(r => r.kind !== 'restaurant')   // Restaurant QRs are not rooms
      .map(r => ({ number: String(r.number || '').trim(), type: r.type || null, floor: r.floor || null, active: r.is_active !== false }))
      .filter(r => r.number)
      .sort((x, y) => x.number.localeCompare(y.number, undefined, { numeric: true }));
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      hotel: { id: req.posHotelId, name: hotel?.hotel_name || null },
      mode: req.posMode,
      rooms: list,
      room_count: list.filter(r => r.active).length,
      restaurant_tables,
      menu_items: menuItems || 0,
      prices_include_tax: true,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
