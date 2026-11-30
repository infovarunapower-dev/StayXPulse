// ─────────────────────────────────────────────────────────────────────────────
//  POS integration — feed for a hotel's own PMS/POS.
//    GET /api/integration/food-orders?since=<ISO>&limit=   (Bearer token)
//    POST /api/integration/food-orders/:id/status          (Bearer token)
//        body { status: 'preparing' | 'delivered' | 'cancelled' } — the POS
//        tells us how far the order is (HMX: KOT printed → preparing,
//        checked out → delivered, cancelled on the POS → cancelled)
//    GET /api/integration/menu                             (Bearer token)
//    GET /api/integration/connection                       (Bearer token)
//        → hotel name, key mode, room list, menu count (HMX "Test connection")
//
//  Token (integration_tokens) maps to one hotel + a mode:
//    • live  → real orders only (TEST-marked orders skipped)
//    • test  → only TEST-marked orders
//  The only write is that status change, on the key's own hotel's orders, only
//  forward (never undoes delivered, never touches a cancelled order). Hotel-scoped, isolated.
// ─────────────────────────────────────────────────────────────────────────────
const express  = require('express');
const router   = express.Router();
const supabase = require('../utils/supabase');
const { findKey, touchKey } = require('../utils/integrationKeys');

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
    const COLS = 'id, room_number, items, total_amount, guest_note, status, created_at, updated_at';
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

// ── Connection check ──────────────────────────────────────────────────────────
// What HMX shows on "Test connection": which hotel this key opens, whether it
// is the live or test feed, the room numbers (an order is tied to a bill by its
// room number, so HMX compares them with its own) and the menu size.
router.get('/connection', tokenAuth, async (req, res) => {
  try {
    const [{ data: hotel, error: hErr }, { data: rooms, error: rErr }, { count: menuItems, error: mErr }] = await Promise.all([
      supabase.from('hotels').select('id, hotel_name').eq('id', req.posHotelId).maybeSingle(),
      supabase.from('rooms').select('number, type, floor, is_active').eq('hotel_id', req.posHotelId),
      supabase.from('food_items').select('id', { count: 'exact', head: true }).eq('hotel_id', req.posHotelId),
    ]);
    if (hErr) throw hErr;
    if (rErr) throw rErr;
    if (mErr) throw mErr;
    const list = (rooms || [])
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
      menu_items: menuItems || 0,
      prices_include_tax: true,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
