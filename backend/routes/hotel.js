const express = require('express');
const router  = express.Router();
const multer  = require('multer');
const path    = require('path');
const { body, validationResult } = require('express-validator');
const { protect, authorize }     = require('../middleware/auth');
const { logoUpload, uploadHotelLogo } = require('../utils/logoUpload');
const { isValidGstin } = require('../utils/gst');
const supabase = require('../utils/supabase');
const { fetchAll } = require('../utils/fetchAll');
const { sendPushToHotel, vapidPublicKey } = require('../utils/push');
const { occupancyGate, ROOM_NOT_OCCUPIED, MSG_ORDER, MSG_SERVICE } = require('../utils/occupancy');
const { requesterFields, insertWithAudit, logStatusEvent } = require('../utils/audit');
const hmxFoodLock = require('../utils/hmxFoodLock');

// Audit columns are stored, never shown to guests (guest responses drop them).
const AUDIT_COLS = ['requester_ip', 'requester_ua'];
// device: 'keep' (restaurant: the phone's own id, as before) | 'null' (room food
// orders: the column existed and was always null for them, keep that shape) |
// 'drop' (service requests: the column is new, so it is not sent at all).
const forGuest = (row, device = 'keep') => {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  for (const c of AUDIT_COLS) delete out[c];
  if (device === 'drop') delete out.guest_device;
  else if (device === 'null' && 'guest_device' in out) out.guest_device = null;
  return out;
};

// Sunver Growth Engine (Requirement 3): the FIRST guest request a hotel ever
// receives means the product actually worked for them → trial_activated. The
// outbox event_id is per-hotel, so a later "first" on the other table is a
// harmless no-op. Error-safe; no-ops until the webhook is configured.
async function maybeTrialActivated(hotelId, table) {
  try {
    const { count } = await supabase.from(table).select('*', { count: 'exact', head: true }).eq('hotel_id', hotelId);
    if ((count || 0) !== 1) return;   // only the very first row on this table
    const sge = require('../utils/sge');
    const { data: h } = await supabase.from('hotels').select('hotel_name, email, phone, sge_aid, attribution').eq('id', hotelId).single();
    if (h) await sge.enqueue('trial_activated', `hotel-${hotelId}`, { ...sge.partyOf(h), channel: 'website', ...sge.attributionOf(h) });
  } catch (_) { /* never affect the guest order */ }
}

// One-time 7 → 14 day trial extension once rooms + menu are set up
// (FOUNDING_OFFER_ENABLED only; returns at once with no DB call when off).
// Awaited before the response because Vercel may freeze the function after it.
async function trialExtensionHook(hotelId) {
  try { await require('../utils/founding').maybeExtendTrial(hotelId); } catch (_) { /* never affect the request */ }
}

const HA  = [protect, authorize('hoteladmin')];
const val = (req, res) => {
  const e = validationResult(req);
  if (!e.isEmpty()) return res.status(422).json({ success: false, errors: e.array() });
  return null;
};

const memUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// Hotels whose Russian menu is being translated right now (per-lambda). Prevents
// a stampede of concurrent guest views each firing a billed Opus call.
const translatingHotels = new Set();

const withHotel = (req, res, next) => {
  if (!req.user.hotel) return res.status(403).json({ success: false, message: 'No hotel associated with this account.' });
  req.hotelId = req.user.hotel.id || req.user.hotel;
  next();
};

// Trial/subscription access gate. Login still works; once the trial or paid plan
// has lapsed the product is blocked with 402 and the app routes the user to the
// upgrade page. Explicit positive rule (blueprint §2): access iff
//   (active  AND plan_valid_to  > now)  OR  (trial AND trial_end_date > now).
const requireActiveHotel = (req, res, next) => {
  const h = req.user.hotel;
  const now = Date.now();
  const active   = h?.subscription_status === 'active' && h?.plan_valid_to  && new Date(h.plan_valid_to).getTime()  > now;
  const trialing = h?.subscription_status === 'trial'  && h?.trial_end_date && new Date(h.trial_end_date).getTime() > now;
  if (active || trialing) return next();
  return res.status(402).json({
    success: false,
    code: 'SUBSCRIPTION_REQUIRED',
    message: 'Your free trial has ended. Please choose a plan to continue using StayXPulse.',
  });
};

const MW      = [...HA, withHotel, requireActiveHotel]; // product endpoints — gated
const MW_OPEN = [...HA, withHotel];                     // billing/status — always reachable

// ── Android push (FCM) device registration ──────────────────────────────────
// MW_OPEN (not MW): a hotel whose trial lapsed must still be able to register
// its device so it gets notified — this isn't a "product" action.
//
// POST /hotel/push-token   { token, platform? }  → upsert + (re)activate
// DELETE /hotel/push-token { token }             → deactivate (explicit logout)
//
// The token is the device's identity: an UPSERT on `token` re-homes it to the
// current user/hotel if the same phone is later used by a different admin.
// IMPORTANT: closing/swiping/OS-killing the app must NOT hit DELETE — only an
// explicit logout does. See frontend AuthContext.logout().
// Public: the browser needs the VAPID public key to subscribe to web push.
// (Public keys are safe to expose; the private key stays server-side.)
router.get('/webpush-key', (req, res) => {
  res.json({ key: vapidPublicKey() });
});

router.post('/push-token', MW_OPEN, async (req, res) => {
  try {
    const token = String(req.body.token || '').trim();
    if (!token) return res.status(400).json({ success: false, message: 'token required' });
    const platform = String(req.body.platform || 'android').slice(0, 20);
    const { error } = await supabase.from('device_tokens').upsert({
      token,
      user_id: req.user.id,
      hotel_id: req.hotelId,
      platform,
      is_active: true,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'token' });
    if (error) throw error;
    res.json({ success: true });
  } catch (e) {
    console.error('[push-token POST]', e.message);
    res.status(500).json({ success: false, message: e.message });
  }
});

router.delete('/push-token', MW_OPEN, async (req, res) => {
  try {
    const token = String(req.body.token || req.query.token || '').trim();
    if (!token) return res.status(400).json({ success: false, message: 'token required' });
    // Only deactivate a token that belongs to THIS user (don't let one account
    // silence another's device).
    const { error } = await supabase.from('device_tokens')
      .update({ is_active: false, updated_at: new Date().toISOString() })
      .eq('token', token).eq('user_id', req.user.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (e) {
    console.error('[push-token DELETE]', e.message);
    res.status(500).json({ success: false, message: e.message });
  }
});

// Guest order history resets daily at 12:00 noon IST (typical checkout) so a new
// guest doesn't see the previous guest's requests. Returns the ISO timestamp of
// the most recent 12:00 noon IST boundary (today's if past noon, else yesterday's).
// Same SX-… code as the POS integration feed (routes/integration.js shortCode),
// so guest, hotel staff and the hotel's POS all name an order the same way.
const orderShortCode = (id) => 'SX-' + (parseInt(String(id).replace(/-/g, '').slice(0, 8), 16) % 1000000).toString().padStart(6, '0');

const GUEST_RESET_HOUR_IST = 12;
const dailyResetCutoffIso = () => {
  const IST = 5.5 * 3600 * 1000;               // IST = UTC+5:30
  const istNow = Date.now() + IST;             // shift so UTC getters read IST wall-clock
  const d = new Date(istNow);
  let cut = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), GUEST_RESET_HOUR_IST, 0, 0, 0);
  if (istNow < cut) cut -= 24 * 3600 * 1000;   // before noon → use yesterday's noon
  return new Date(cut - IST).toISOString();    // convert back to real UTC
};

// Kitchen serving hours (IST). Returns whether food ordering is open right now.
// Handles windows that cross midnight (e.g. 18:00–02:00). If the feature is off
// or the times are missing/invalid, the kitchen is treated as always open so a
// misconfiguration can never silently block every hotel's ordering.
const toMin = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  const h = +m[1], mi = +m[2];
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
};
const kitchenStatus = (hotel) => {
  const enabled = !!hotel?.kitchen_hours_enabled;
  // Prefer the multi-window slots array; fall back to the legacy single window.
  let raw = Array.isArray(hotel?.kitchen_slots) ? hotel.kitchen_slots : [];
  if (!raw.length && hotel?.kitchen_open && hotel?.kitchen_close) {
    raw = [{ open: hotel.kitchen_open, close: hotel.kitchen_close }];
  }
  const valid = raw
    .map(s => ({ open: s.open, close: s.close, o: toMin(s.open), c: toMin(s.close) }))
    .filter(s => s.o != null && s.c != null && s.o !== s.c);
  const slots = valid.map(s => ({ open: s.open, close: s.close }));
  // open/close kept for older clients that read a single window.
  const first = slots[0] || { open: hotel?.kitchen_open || null, close: hotel?.kitchen_close || null };
  if (!enabled || valid.length === 0) {
    return { enabled, slots, open: first.open, close: first.close, isOpen: true };
  }
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
  const now = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const inSlot = (s) => s.o < s.c ? (now >= s.o && now < s.c) : (now >= s.o || now < s.c);  // c<o ⇒ overnight
  return { enabled, slots, open: first.open, close: first.close, isOpen: valid.some(inSlot) };
};

// Whether a hotel's subscription currently permits the LIVE product — guest
// ordering included. Mirrors requireActiveHotel exactly: an active plan still
// within its valid-to window, or a trial still within its end date. Any missing
// field ⇒ treated as inactive. Used to stop guest QR ordering once a hotel's
// trial/plan lapses (the dashboard is already blocked by requireActiveHotel).
const isHotelSubActive = (h) => {
  if (!h) return false;
  const now = Date.now();
  const active   = h.subscription_status === 'active' && h.plan_valid_to  && new Date(h.plan_valid_to).getTime()  > now;
  const trialing = h.subscription_status === 'trial'  && h.trial_end_date && new Date(h.trial_end_date).getTime() > now;
  return !!(active || trialing);
};

// Restaurant QR guest phone id: random, made by the guest page and kept in its
// browser. Only a short token of safe characters is accepted.
const guestDevice = (v) => { const s = String(v || '').trim(); return /^[A-Za-z0-9_-]{12,64}$/.test(s) ? s : null; };

// "Today"/"Yesterday" filters use Indian midnight, not server (UTC) midnight —
// the server runs in UTC where midnight is 5:30 AM IST, which hid late-evening
// requests from the "Today" view for Indian hotels.
const istDayStartIso = (daysAgo = 0) => {
  const IST = 5.5 * 3600 * 1000;
  const d = new Date(Date.now() + IST);
  const cut = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - daysAgo, 0, 0, 0, 0);
  return new Date(cut - IST).toISOString();
};

// ════════════════════════════════════════════════════════════════════
// ROOMS
// ════════════════════════════════════════════════════════════════════
router.get('/rooms', MW, async (req, res) => {
  try {
    let query = supabase
      .from('rooms')
      .select('*')
      .eq('hotel_id', req.hotelId)
      // Room QRs by default; ?kind=restaurant lists the Restaurant QRs (migration 029)
      .eq('kind', req.query.kind === 'restaurant' ? 'restaurant' : 'room');
    if (req.query.kind === 'restaurant') query = query.eq('is_active', true);   // removed ones are kept only for their orders
    const { data, error } = await query.order('number', { ascending: true });
    if (!error && req.query.kind === 'restaurant') {
      // restaurant, then table in natural order (T2 before T10)
      data.sort((x, y) => String(x.outlet_name || '').localeCompare(String(y.outlet_name || '')) || String(x.table_no || '').localeCompare(String(y.table_no || ''), undefined, { numeric: true }));
    }
    if (error) throw error;
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/rooms', [...MW, body('number').trim().notEmpty().withMessage('Room number required')], async (req, res) => {
  if (val(req, res)) return;
  try {
    const { data: exists } = await supabase.from('rooms').select('id').eq('hotel_id', req.hotelId).eq('number', req.body.number);
    if (exists && exists.length > 0) return res.status(409).json({ success: false, message: `Room ${req.body.number} already exists.` });

    // Enforce the plan's room limit. Trial hotels (no plan yet) are capped so
    // they must subscribe to scale; paid hotels get their plan's max_rooms.
    // Only *new* rooms beyond the limit are blocked — existing rooms are untouched.
    const TRIAL_ROOM_LIMIT = 10;
    const { data: hotelRow } = await supabase.from('hotels')
      .select('subscription_status, plans(name, max_rooms)')
      .eq('id', req.hotelId).single();
    const onTrial = hotelRow?.subscription_status === 'trial';
    const planName = hotelRow?.plans?.name || null;
    const limit = onTrial ? TRIAL_ROOM_LIMIT : (hotelRow?.plans?.max_rooms ?? null);
    if (limit != null && Number.isFinite(limit)) {
      // Restaurant QRs are not rooms: they never count towards the plan's room limit
      const { count } = await supabase.from('rooms')
        .select('*', { count: 'exact', head: true }).eq('hotel_id', req.hotelId).eq('kind', 'room');
      if ((count || 0) >= limit) {
        return res.status(403).json({
          success: false,
          code: 'ROOM_LIMIT_REACHED',
          message: onTrial
            ? `Your free trial allows up to ${limit} rooms. Subscribe to a plan to add more.`
            : `Your ${planName || 'current'} plan allows up to ${limit} rooms. Upgrade your plan to add more rooms.`,
        });
      }
    }

    // rooms.type has a CHECK constraint with capitalised values, so a lowercase
    // default (or any unknown value) fails the insert with a 500 instead of a
    // useful message.
    const ROOM_TYPES = ['Standard', 'Deluxe', 'Suite', 'Executive Suite', 'Villa'];
    const type = ROOM_TYPES.includes(req.body.type) ? req.body.type : 'Standard';

    const insert = {
      hotel_id: req.hotelId,
      number: req.body.number,
      type,
      floor: req.body.floor || null,
      is_active: true,
      wifi_ssid: req.body.wifiSsid?.trim() || null,
      wifi_password: req.body.wifiPassword?.trim() || null,
    };
    let { data, error } = await supabase.from('rooms').insert(insert).select().single();
    // Self-heal: if migration 022 (wifi columns) hasn't run yet, insert without them.
    if (error && /column|schema cache|wifi_/i.test(error.message || '')) {
      const { wifi_ssid, wifi_password, ...base } = insert;
      ({ data, error } = await supabase.from('rooms').insert(base).select().single());
    }
    if (error) throw error;
    await trialExtensionHook(req.hotelId);
    res.status(201).json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Edit a room's WiFi credentials (so existing rooms can get WiFi without being
// recreated). Scoped to the caller's hotel.
router.patch('/rooms/:id', MW, async (req, res) => {
  try {
    const update = {
      wifi_ssid: req.body.wifiSsid?.trim() || null,
      wifi_password: req.body.wifiPassword?.trim() || null,
    };
    const { data, error } = await supabase.from('rooms')
      .update(update).eq('id', req.params.id).eq('hotel_id', req.hotelId).select().single();
    if (error) {
      if (/column|schema cache|wifi_/i.test(error.message || '')) {
        return res.status(400).json({ success: false, message: 'Run migration 022 (room WiFi columns) first.' });
      }
      throw error;
    }
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ════════════════════════════════════════════════════════════════════
// RESTAURANT QR — the hotel adds its restaurant TABLES the same way it adds
// rooms: each table gets its own QR. Stored as a `rooms` row with
// kind = 'restaurant', outlet_name (restaurant) and table_no (the table number
// or name the hotel uses); `number` = "<restaurant> · Table <table>" keeps it
// unique. Guest page, ordering, cancel, alerts and the HMX feed are the same as
// for a room; its orders carry order_type = 'restaurant' + restaurant + table.
// ════════════════════════════════════════════════════════════════════
const cleanName = (v, max) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);
const tableKey  = (outlet, table) => `${outlet} · Table ${table}`;

router.post('/restaurants/tables', MW, async (req, res) => {
  try {
    const outlet = cleanName(req.body.outlet, 60);
    const table  = cleanName(req.body.table, 20);
    if (!outlet) return res.status(400).json({ success: false, message: 'Restaurant name is required.' });
    if (!table)  return res.status(400).json({ success: false, message: 'Table number or name is required.' });
    const number = tableKey(outlet, table);
    const { data: exists } = await supabase.from('rooms').select('id').eq('hotel_id', req.hotelId).eq('number', number);
    if (exists && exists.length) return res.status(409).json({ success: false, message: `Table ${table} already exists in ${outlet}.` });
    const { data, error } = await supabase.from('rooms')
      .insert({ hotel_id: req.hotelId, number, type: 'Standard', floor: null, is_active: true, kind: 'restaurant', outlet_name: outlet, table_no: table })
      .select().single();
    if (error) {
      if (/kind|outlet_name|table_no|column|schema cache/i.test(error.message || '')) return res.status(400).json({ success: false, message: 'Restaurant QR is being set up (migration 029). Try again shortly.' });
      throw error;
    }
    res.status(201).json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Change a table's number/name (or move it to another restaurant name). The
// printed QR keeps working (it carries the token); new orders carry the new name.
router.patch('/restaurants/tables/:id', MW, async (req, res) => {
  try {
    const outlet = cleanName(req.body.outlet, 60);
    const table  = cleanName(req.body.table, 20);
    if (!outlet || !table) return res.status(400).json({ success: false, message: 'Restaurant name and table are required.' });
    const number = tableKey(outlet, table);
    const { data: clash } = await supabase.from('rooms').select('id').eq('hotel_id', req.hotelId).eq('number', number).neq('id', req.params.id);
    if (clash && clash.length) return res.status(409).json({ success: false, message: `Table ${table} already exists in ${outlet}.` });
    const { data, error } = await supabase.from('rooms').update({ number, outlet_name: outlet, table_no: table })
      .eq('id', req.params.id).eq('hotel_id', req.hotelId).eq('kind', 'restaurant').select().maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: 'Table not found.' });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Rename a restaurant: every one of its tables follows.
router.post('/restaurants/rename', MW, async (req, res) => {
  try {
    const from = cleanName(req.body.from, 60);
    const to   = cleanName(req.body.to, 60);
    if (!from || !to) return res.status(400).json({ success: false, message: 'Restaurant name is required.' });
    const { data: tables, error } = await supabase.from('rooms').select('id, table_no')
      .eq('hotel_id', req.hotelId).eq('kind', 'restaurant').eq('is_active', true).eq('outlet_name', from);
    if (error) throw error;
    if (!tables || !tables.length) return res.status(404).json({ success: false, message: 'Restaurant not found.' });
    if (from === to) return res.json({ success: true, data: { updated: 0 } });
    const { data: clash } = await supabase.from('rooms').select('id').eq('hotel_id', req.hotelId)
      .in('number', tables.map(t => tableKey(to, t.table_no)));
    if (clash && clash.length) return res.status(409).json({ success: false, message: `${to} already has a table with the same number. Rename that one first.` });
    for (const t of tables) {
      const { error: e } = await supabase.from('rooms').update({ outlet_name: to, number: tableKey(to, t.table_no) }).eq('id', t.id).eq('hotel_id', req.hotelId);
      if (e) throw e;
    }
    res.json({ success: true, data: { updated: tables.length } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Remove a table's QR: it stops working at once, but the row is kept (switched
// off and renamed out of the way) so the table's past orders stay in the
// reports — deleting the row would delete its orders with it.
router.delete('/restaurants/tables/:id', MW, async (req, res) => {
  try {
    const { data: r } = await supabase.from('rooms').select('id, number')
      .eq('id', req.params.id).eq('hotel_id', req.hotelId).eq('kind', 'restaurant').maybeSingle();
    if (!r) return res.status(404).json({ success: false, message: 'Table not found.' });
    const { error } = await supabase.from('rooms')
      .update({ is_active: false, number: `${r.number} (removed ${new Date().toISOString().slice(0, 16)})` })
      .eq('id', r.id).eq('hotel_id', req.hotelId);
    if (error) throw error;
    res.json({ success: true, message: 'Table QR removed' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.delete('/rooms/:id', MW, async (req, res) => {
  try {
    // rooms only: a Restaurant QR is removed through DELETE /restaurants/:id, which keeps its orders
    const { error } = await supabase.from('rooms').delete().eq('id', req.params.id).eq('hotel_id', req.hotelId).eq('kind', 'room');
    if (error) throw error;
    res.json({ success: true, message: 'Room deleted' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// All food orders + service requests for one room (admin view). Returns the
// full recent history regardless of the guest-view clear — the admin keeps
// everything.
router.get('/rooms/:id/activity', MW, async (req, res) => {
  try {
    const { data: room } = await supabase.from('rooms').select('id, number, guest_cleared_at')
      .eq('id', req.params.id).eq('hotel_id', req.hotelId).maybeSingle();
    if (!room) return res.status(404).json({ success: false, message: 'Room not found' });

    const [{ data: orders }, { data: requests }] = await Promise.all([
      supabase.from('food_orders').select('*').eq('room_id', room.id).order('created_at', { ascending: false }).limit(50),
      supabase.from('service_requests').select('*').eq('room_id', room.id).order('created_at', { ascending: false }).limit(50),
    ]);
    res.json({ success: true, data: { room, orders: orders || [], requests: requests || [] } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Reset what THIS room's guest sees under "My Orders" (checkout/turnover).
// Non-destructive: stamps guest_cleared_at; nothing is deleted.
router.post('/rooms/:id/clear-guest', MW, async (req, res) => {
  try {
    const { data, error } = await supabase.from('rooms')
      .update({ guest_cleared_at: new Date().toISOString() })
      .eq('id', req.params.id).eq('hotel_id', req.hotelId).select('id, guest_cleared_at').single();
    if (error) throw error;
    res.json({ success: true, data, message: 'Guest view cleared' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ════════════════════════════════════════════════════════════════════
// SERVICE OPTIONS (per-hotel Room-Service list shown on the guest page)
// ════════════════════════════════════════════════════════════════════
router.get('/service-options', MW, async (req, res) => {
  try {
    // First visit: seed the standard defaults (is_default = true) so the hotel
    // can toggle Available/Not-available and edit them.
    const { count } = await supabase.from('service_options')
      .select('*', { count: 'exact', head: true }).eq('hotel_id', req.hotelId).eq('is_default', true);
    if (!count) {
      const rows = require('../utils/defaultServices').map((s, i) => ({
        hotel_id: req.hotelId, icon: s.icon, label: s.label, sort_order: i, is_default: true, is_active: true,
      }));
      await supabase.from('service_options').insert(rows);
    }
    const { data, error } = await supabase.from('service_options')
      .select('*').eq('hotel_id', req.hotelId)
      .order('is_default', { ascending: false }).order('sort_order', { ascending: true }).order('created_at', { ascending: true });
    if (error) throw error;
    res.json({ success: true, data: data || [] });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Edit a service (icon/label) or toggle its availability.
router.patch('/service-options/:id', MW, async (req, res) => {
  try {
    const update = {};
    if (typeof req.body.is_active === 'boolean') update.is_active = req.body.is_active;
    if (typeof req.body.label === 'string' && req.body.label.trim()) update.label = req.body.label.trim().slice(0, 60);
    if (typeof req.body.icon === 'string') update.icon = (req.body.icon.trim().slice(0, 8)) || '🛎';
    if (Object.keys(update).length === 0) return res.status(400).json({ success: false, message: 'Nothing to update' });
    const { data, error } = await supabase.from('service_options')
      .update(update).eq('id', req.params.id).eq('hotel_id', req.hotelId).select().single();
    if (error) throw error;
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/service-options', [...MW, body('label').trim().notEmpty().withMessage('Service name is required')], async (req, res) => {
  const err = validationResult(req);
  if (!err.isEmpty()) return res.status(422).json({ success: false, message: err.array()[0].msg });
  try {
    const label = String(req.body.label).trim().slice(0, 60);
    const icon  = (String(req.body.icon || '').trim().slice(0, 8)) || '🛎';
    // Next sort order = end of the list.
    const { data: last } = await supabase.from('service_options')
      .select('sort_order').eq('hotel_id', req.hotelId).order('sort_order', { ascending: false }).limit(1).maybeSingle();
    const sort_order = (last?.sort_order ?? -1) + 1;
    const { data, error } = await supabase.from('service_options')
      .insert({ hotel_id: req.hotelId, icon, label, sort_order }).select().single();
    if (error) throw error;
    res.status(201).json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.delete('/service-options/:id', MW, async (req, res) => {
  try {
    const { error } = await supabase.from('service_options').delete().eq('id', req.params.id).eq('hotel_id', req.hotelId);
    if (error) throw error;
    res.json({ success: true, message: 'Service removed' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ════════════════════════════════════════════════════════════════════
// FOOD ITEMS
// ════════════════════════════════════════════════════════════════════
router.get('/food', MW, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('food_items')
      .select('*')
      .eq('hotel_id', req.hotelId)
      .order('category', { ascending: true })
      .order('sort_order', { ascending: true })
      .order('name', { ascending: true });
    if (error) throw error;
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/food', [...MW, body('name').trim().notEmpty(), body('price').isNumeric(), body('category').trim().notEmpty()], async (req, res) => {
  if (val(req, res)) return;
  try {
    const { data, error } = await supabase.from('food_items').insert({
      hotel_id: req.hotelId,
      name: req.body.name,
      description: req.body.description || '',
      price: req.body.price,
      category: req.body.category,
      is_veg: req.body.isVeg !== undefined ? req.body.isVeg : true,
      is_available: true,
      image_emoji: req.body.imageEmoji || '🍽',
      sort_order: req.body.sortOrder || 0,
    }).select().single();
    if (error) throw error;
    await trialExtensionHook(req.hotelId);
    res.status(201).json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.put('/food/:id', MW, async (req, res) => {
  try {
    const { data, error } = await supabase.from('food_items').update({
      name: req.body.name,
      description: req.body.description,
      price: req.body.price,
      category: req.body.category,
      is_veg: req.body.isVeg,
      image_emoji: req.body.imageEmoji,
      sort_order: req.body.sortOrder,
      // Invalidate the cached Russian translation — it will be regenerated on the
      // next Russian guest view from the new text.
      name_ru: null, description_ru: null, category_ru: null,
    }).eq('id', req.params.id).eq('hotel_id', req.hotelId).select().single();
    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, message: 'Item not found' });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.patch('/food/:id/availability', MW, async (req, res) => {
  try {
    const { data, error } = await supabase.from('food_items')
      .update({ is_available: req.body.isAvailable })
      .eq('id', req.params.id).eq('hotel_id', req.hotelId).select().single();
    if (error) throw error;
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.delete('/food/:id', MW, async (req, res) => {
  try {
    const { error } = await supabase.from('food_items').delete().eq('id', req.params.id).eq('hotel_id', req.hotelId);
    if (error) throw error;
    res.json({ success: true, message: 'Item deleted' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ── Kitchen hours ────────────────────────────────────────────────────────────
router.get('/kitchen-hours', MW, async (req, res) => {
  try {
    // Fall back to the legacy columns if migration 016 (kitchen_slots) hasn't run.
    let sel = await supabase.from('hotels')
      .select('kitchen_hours_enabled, kitchen_slots, kitchen_open, kitchen_close').eq('id', req.hotelId).single();
    if (sel.error) sel = await supabase.from('hotels')
      .select('kitchen_hours_enabled, kitchen_open, kitchen_close').eq('id', req.hotelId).single();
    if (sel.error) throw sel.error;
    res.json({ success: true, data: { ...kitchenStatus(sel.data) } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.put('/kitchen-hours', MW, async (req, res) => {
  try {
    const enabled = !!req.body.enabled;
    // Accept the new `slots` array; fall back to a single open/close (older app).
    let raw = Array.isArray(req.body.slots) ? req.body.slots : null;
    if (!raw && (req.body.open || req.body.close)) raw = [{ open: req.body.open, close: req.body.close }];
    const slots = (raw || [])
      .map(s => ({ open: String(s.open || '').trim(), close: String(s.close || '').trim() }))
      .filter(s => s.open || s.close);
    if (enabled) {
      if (slots.length === 0)
        return res.status(400).json({ success: false, message: 'Add at least one serving window.' });
      for (const s of slots) {
        if (toMin(s.open) == null || toMin(s.close) == null)
          return res.status(400).json({ success: false, message: 'Each window needs a valid open and close time (HH:MM).' });
        if (toMin(s.open) === toMin(s.close))
          return res.status(400).json({ success: false, message: 'A window’s open and close time cannot be the same.' });
      }
    }
    const first = slots[0] || {};
    const legacy = { kitchen_hours_enabled: enabled, kitchen_open: first.open || null, kitchen_close: first.close || null };
    // Try with kitchen_slots; if that column doesn't exist yet, save the legacy
    // single window (first slot) so ordering hours still work pre-migration.
    let up = await supabase.from('hotels')
      .update({ ...legacy, kitchen_slots: slots })
      .eq('id', req.hotelId).select('kitchen_hours_enabled, kitchen_slots, kitchen_open, kitchen_close').single();
    if (up.error) up = await supabase.from('hotels')
      .update(legacy).eq('id', req.hotelId).select('kitchen_hours_enabled, kitchen_open, kitchen_close').single();
    if (up.error) throw up.error;
    res.json({ success: true, data: { ...kitchenStatus(up.data) }, message: 'Kitchen hours saved' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Bulk delete — remove several menu items at once. Scoped to this hotel so a
// stray id from another hotel can never be deleted.
router.post('/food/bulk-delete', MW, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ success: false, message: 'No items selected.' });
    // Delete in chunks so any number of items works — a very long id list would
    // otherwise overflow the query string. 200 UUIDs per batch is well within limits.
    let deleted = 0;
    for (let i = 0; i < ids.length; i += 200) {
      const batch = ids.slice(i, i + 200);
      const { data, error } = await supabase.from('food_items')
        .delete().eq('hotel_id', req.hotelId).in('id', batch).select('id');
      if (error) throw error;
      deleted += (data || []).length;
    }
    res.json({ success: true, deleted, message: `${deleted} item${deleted === 1 ? '' : 's'} deleted` });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Read a veg / non-veg column from a spreadsheet row, tolerant of how people
// actually label it. Checks the non-veg signal FIRST because "non-veg" contains
// the substring "veg". Defaults to veg only when nothing says otherwise.
const VEG_KEYS = ['isveg','is_veg','veg','vegnonveg','veg_non_veg','veg/non-veg','veg / non-veg','veg/nonveg',
  'veg or non-veg','veg or non veg','veg?','vegetarian','type','food type','foodtype'];
const detectVeg = (r) => {
  let raw = '';
  for (const k of VEG_KEYS) {
    if (r[k] != null && String(r[k]).trim() !== '') { raw = String(r[k]); break; }
  }
  const s = raw.toLowerCase().trim();
  if (!s) return true;   // no info → assume veg
  if (/non|\bnv\b|n-v|nonveg|\bfalse\b|\bno\b|^0$|egg|chicken|mutton|fish|prawn|meat|\bnv\b/.test(s)) return false;
  return true;           // veg / true / yes / v / 1 / etc.
};

// Bulk upload
router.post('/food/bulk', MW, memUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });
    const ext = path.extname(req.file.originalname).toLowerCase();
    let rows = [];

    if (ext === '.csv') {
      const text = req.file.buffer.toString('utf-8');
      const lines = text.split('\n').filter(l => l.trim());
      const headers = lines[0].split(',').map(h => h.trim().toLowerCase().replace(/"/g, ''));
      for (let i = 1; i < lines.length; i++) {
        const vals = lines[i].split(',').map(v => v.trim().replace(/"/g, ''));
        if (vals.length < 2) continue;
        const obj = {};
        headers.forEach((h, idx) => obj[h] = vals[idx] || '');
        rows.push(obj);
      }
    } else if (ext === '.xlsx' || ext === '.xls') {
      const XLSX = require('xlsx');
      const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
      rows = rows.map(r => {
        const norm = {};
        Object.keys(r).forEach(k => norm[k.toLowerCase().trim()] = String(r[k]).trim());
        return norm;
      });
    } else {
      return res.status(400).json({ success: false, message: 'Only .csv, .xlsx, .xls files supported' });
    }

    const toInsert = rows
      .filter(r => r.name && r.price && r.category)
      .map(r => ({
        hotel_id: req.hotelId,
        name: r.name,
        description: r.description || '',
        price: parseFloat(r.price) || 0,
        category: r.category,
        is_veg: detectVeg(r),
        is_available: true,
        image_emoji: r.emoji || r.imageemoji || '🍽',
      }));

    if (toInsert.length === 0)
      return res.status(400).json({ success: false, message: 'No valid rows found. Required columns: name, price, category' });

    const { error } = await supabase.from('food_items').insert(toInsert);
    if (error) throw error;
    await trialExtensionHook(req.hotelId);
    res.json({ success: true, message: `${toInsert.length} items imported successfully`, count: toInsert.length });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// Import an array of menu items directly (starter templates + AI menu scan preview)
router.post('/food/bulk-json', MW, async (req, res) => {
  try {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    const toInsert = items
      .filter(r => r && r.name && r.category && r.price !== undefined && r.price !== '')
      .slice(0, 300)
      .map(r => ({
        hotel_id: req.hotelId,
        name: String(r.name).trim().slice(0, 120),
        description: String(r.description || '').trim().slice(0, 300),
        price: Math.max(0, parseFloat(r.price) || 0),
        category: String(r.category).trim().slice(0, 60),
        is_veg: r.isVeg !== false && String(r.isVeg).toLowerCase() !== 'false',
        is_available: true,
        image_emoji: r.emoji || '🍽',
      }));

    if (toInsert.length === 0)
      return res.status(400).json({ success: false, message: 'No valid items. Each item needs name, price and category.' });

    const { error } = await supabase.from('food_items').insert(toInsert);
    if (error) throw error;
    await trialExtensionHook(req.hotelId);
    res.json({ success: true, message: `${toInsert.length} items added to your menu`, count: toInsert.length });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// AI menu-card scan: photo of a printed menu → structured items. Returns the
// extracted items for client-side preview/editing; nothing is inserted here —
// the client imports the confirmed list via /food/bulk-json.
const MENU_SCAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'price', 'category', 'isVeg', 'emoji', 'description'],
        properties: {
          name:        { type: 'string' },
          price:       { type: 'number' },
          category:    { type: 'string' },
          isVeg:       { type: 'boolean' },
          emoji:       { type: 'string' },
          description: { type: 'string' },
        },
      },
    },
  },
};

router.post('/food/scan-menu', MW, memUpload.single('image'), async (req, res) => {
  try {
    if (!process.env.ANTHROPIC_API_KEY)
      return res.status(503).json({ success: false, message: 'Menu scanning is not set up yet. Add ANTHROPIC_API_KEY to the server environment.' });
    if (!req.file) return res.status(400).json({ success: false, message: 'No image uploaded' });
    if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(req.file.mimetype))
      return res.status(400).json({ success: false, message: 'Upload a JPEG, PNG or WebP photo of your menu card' });

    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic();

    const response = await client.messages.create({
      model: 'claude-opus-4-8',
      max_tokens: 16000,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'low', format: { type: 'json_schema', schema: MENU_SCAN_SCHEMA } },
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: req.file.mimetype, data: req.file.buffer.toString('base64') } },
          {
            type: 'text',
            text: 'This is a photo of a hotel/restaurant menu card (likely Indian). Extract every food and drink item. ' +
              'price: the number only, in rupees; if an item lists Half/Full or multiple sizes with different prices, output one item per size (e.g. "Chicken Biryani (Half)"). ' +
              'category: use the menu\'s own section headings; if none, infer a sensible one (Breakfast, Starters, Main Course, Breads, Rice & Biryani, Chinese, Beverages, Desserts). ' +
              'isVeg: from the green/red markings if present, otherwise judge from the dish (chicken/mutton/fish/egg/prawn = false). ' +
              'emoji: one food emoji that suits the dish. ' +
              'description: only if a description is actually printed on the menu, else empty string. ' +
              'Skip decorative text, taglines, hotel name, GST notes and page numbers. If part of the menu is unreadable, extract what you can.',
          },
        ],
      }],
    });

    if (response.stop_reason === 'refusal')
      return res.status(422).json({ success: false, message: 'The AI declined to process this image. Try a clearer photo of the menu card.' });
    if (response.stop_reason === 'max_tokens')
      return res.status(422).json({ success: false, message: 'This menu is too large for one scan. Try photographing one page at a time.' });

    const textBlock = response.content.find(b => b.type === 'text');
    const parsed = JSON.parse(textBlock.text);
    res.json({ success: true, data: parsed.items || [] });
  } catch (e) {
    const msg = e.status === 429 ? 'Scanner is busy right now, try again in a minute.' : (e.message || 'Scan failed');
    res.status(500).json({ success: false, message: msg });
  }
});

// ════════════════════════════════════════════════════════════════════
// SERVICE REQUESTS
// ════════════════════════════════════════════════════════════════════
router.get('/service-requests', MW, async (req, res) => {
  try {
    const { filter = 'all', status, from, to, page = 1, limit = 50 } = req.query;
    let query = supabase.from('service_requests').select('*', { count: 'exact' }).eq('hotel_id', req.hotelId);

    const today = istDayStartIso(0);
    const yesterday = istDayStartIso(1);

    if (filter === 'today') query = query.gte('created_at', today);
    else if (filter === 'yesterday') query = query.gte('created_at', yesterday).lt('created_at', today);
    // Custom date range — apply whichever bound is set (works with just one).
    if (from) query = query.gte('created_at', new Date(from).toISOString());
    if (to)   query = query.lte('created_at', new Date(new Date(to).setHours(23, 59, 59, 999)).toISOString());
    if (status && status !== 'all') query = query.eq('status', status);

    query = query.order('created_at', { ascending: false }).range((page - 1) * limit, page * limit - 1);

    const { data, error, count } = await query;
    if (error) throw error;

    const { count: pendingCount } = await supabase.from('service_requests').select('*', { count: 'exact', head: true }).eq('hotel_id', req.hotelId).eq('status', 'pending');

    res.json({ success: true, data, total: count, pendingCount });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.patch('/service-requests/:id/status', MW, async (req, res) => {
  try {
    const SR_STATUSES = ['pending', 'in-progress', 'completed', 'cancelled'];
    if (!SR_STATUSES.includes(req.body.status)) return res.status(400).json({ success: false, message: 'Invalid status.' });
    const update = { status: req.body.status };
    if (req.body.status === 'completed') update.completed_at = new Date().toISOString();
    // audit: the status before (best effort, never blocks the change)
    let before = null;
    try { ({ data: before } = await supabase.from('service_requests').select('status').eq('id', req.params.id).eq('hotel_id', req.hotelId).maybeSingle()); } catch (_) { /* ignore */ }
    const { data, error } = await supabase.from('service_requests').update(update).eq('id', req.params.id).eq('hotel_id', req.hotelId).select().single();
    if (error) throw error;
    await logStatusEvent(req, 'service', { id: data.id, hotelId: req.hotelId, from: before ? before.status : null, to: data.status, actor: { type: 'staff', user: req.user } });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ════════════════════════════════════════════════════════════════════
// FOOD ORDERS
// ════════════════════════════════════════════════════════════════════
router.get('/food-orders', MW, async (req, res) => {
  try {
    const { filter = 'all', status, from, to, page = 1, limit = 50 } = req.query;
    let query = supabase.from('food_orders').select('*', { count: 'exact' }).eq('hotel_id', req.hotelId);

    const today = istDayStartIso(0);
    const yesterday = istDayStartIso(1);

    if (filter === 'today') query = query.gte('created_at', today);
    else if (filter === 'yesterday') query = query.gte('created_at', yesterday).lt('created_at', today);
    // Custom date range — apply whichever bound is set (works with just one).
    if (from) query = query.gte('created_at', new Date(from).toISOString());
    if (to)   query = query.lte('created_at', new Date(new Date(to).setHours(23, 59, 59, 999)).toISOString());
    if (status && status !== 'all') query = query.eq('status', status);

    query = query.order('created_at', { ascending: false }).range((page - 1) * limit, page * limit - 1);

    const { data, error, count } = await query;
    if (error) throw error;

    const { count: pendingCount } = await supabase.from('food_orders').select('*', { count: 'exact', head: true }).eq('hotel_id', req.hotelId).eq('status', 'pending');

    // statusLock: the hotel's food order status comes from HMX (switch ON and
    // HMX alive) → the dashboard hides the status controls. Additive key.
    const lock = await hmxFoodLock.foodStatusLock(req.user.hotel);
    res.json({ success: true, data, total: count, pendingCount,
      statusLock: { locked: lock.locked, by: lock.locked ? 'hmx' : null, reason: lock.reason } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.patch('/food-orders/:id/status', MW, async (req, res) => {
  try {
    const FO_STATUSES = ['pending', 'preparing', 'delivered', 'cancelled'];
    if (!FO_STATUSES.includes(req.body.status)) return res.status(400).json({ success: false, message: 'Invalid status.' });
    // HMX owns food order status for this hotel (switch ON + HMX alive): refuse
    // BEFORE reading or writing any order. Applies to every staff client (web,
    // new and old Android apps). Room and restaurant-table orders alike.
    const lock = await hmxFoodLock.foodStatusLock(req.user.hotel);
    if (lock.locked) return res.status(409).json({ success: false, code: hmxFoodLock.CODE, message: hmxFoodLock.MESSAGE });
    // updated_at lets the POS integration feed detect status changes (incl.
    // cancelled). Self-heals if migration 025 hasn't run (column absent).
    // audit: the status before (best effort, never blocks the change)
    let before = null;
    try { ({ data: before } = await supabase.from('food_orders').select('status').eq('id', req.params.id).eq('hotel_id', req.hotelId).maybeSingle()); } catch (_) { /* ignore */ }
    let { data, error } = await supabase.from('food_orders').update({ status: req.body.status, updated_at: new Date().toISOString() }).eq('id', req.params.id).eq('hotel_id', req.hotelId).select().single();
    if (error && /updated_at|column|schema cache/i.test(error.message || '')) {
      ({ data, error } = await supabase.from('food_orders').update({ status: req.body.status }).eq('id', req.params.id).eq('hotel_id', req.hotelId).select().single());
    }
    if (error) throw error;
    await logStatusEvent(req, 'food', { id: data.id, hotelId: req.hotelId, from: before ? before.status : null, to: data.status, actor: { type: 'staff', user: req.user } });
    res.json({ success: true, data });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ════════════════════════════════════════════════════════════════════
// ANALYTICS
// ════════════════════════════════════════════════════════════════════
router.get('/analytics', MW, async (req, res) => {
  try {
    const hotelId = req.hotelId;
    // IST day boundary so "Today" here matches the orders-list "Today" tab
    // (both use istDayStartIso); otherwise 00:00–05:30 IST orders land on the
    // wrong day.
    const startOfToday = istDayStartIso(0);
    // 7-day rolling window for the daily charts.
    const startOf7 = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const istDay = (ts) => new Date(new Date(ts).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

    const [
      { count: totalOrders },
      { count: todayOrders },
      { data: allOrders },
      { data: todayOrdersData },
      { count: totalRequests },
      { count: pendingRequests },
      { data: recentOrders },
      { data: weekOrders },
      { data: itemOrders },
      { data: menuItems },
    ] = await Promise.all([
      supabase.from('food_orders').select('*', { count: 'exact', head: true }).eq('hotel_id', hotelId),
      supabase.from('food_orders').select('*', { count: 'exact', head: true }).eq('hotel_id', hotelId).gte('created_at', startOfToday),
      // Sum EVERY non-cancelled order (paged past the 1000-row cap) for lifetime revenue.
      fetchAll(() => supabase.from('food_orders').select('total_amount, status').eq('hotel_id', hotelId).neq('status', 'cancelled').order('id', { ascending: true })).then(data => ({ data })),
      supabase.from('food_orders').select('total_amount').eq('hotel_id', hotelId).gte('created_at', startOfToday).neq('status', 'cancelled'),
      supabase.from('service_requests').select('*', { count: 'exact', head: true }).eq('hotel_id', hotelId),
      supabase.from('service_requests').select('*', { count: 'exact', head: true }).eq('hotel_id', hotelId).eq('status', 'pending'),
      supabase.from('food_orders').select('*').eq('hotel_id', hotelId).order('created_at', { ascending: false }).limit(5),
      // Last 7 days → Daily Orders + Daily Revenue charts.
      supabase.from('food_orders').select('created_at, total_amount').eq('hotel_id', hotelId).neq('status', 'cancelled').gte('created_at', startOf7),
      // Recent orders WITH line items → Top Items + Revenue by Category.
      supabase.from('food_orders').select('items, total_amount').eq('hotel_id', hotelId).neq('status', 'cancelled').order('created_at', { ascending: false }).limit(1000),
      // Menu → map each line item to its category.
      supabase.from('food_items').select('id, name, category').eq('hotel_id', hotelId),
    ]);

    const totalRevenue = (allOrders || []).reduce((sum, o) => sum + (o.total_amount || 0), 0);
    const todayRevenue = (todayOrdersData || []).reduce((sum, o) => sum + (o.total_amount || 0), 0);

    // Daily orders + revenue, grouped by calendar day (the UI fills gaps to 0).
    const dailyMap = {};
    (weekOrders || []).forEach(o => {
      if (!o.created_at) return;
      const day = istDay(o.created_at);   // IST calendar day 'YYYY-MM-DD'
      if (!dailyMap[day]) dailyMap[day] = { count: 0, revenue: 0 };
      dailyMap[day].count += 1;
      dailyMap[day].revenue += (o.total_amount || 0);
    });
    const dailyOrders = Object.keys(dailyMap).map(day => ({ _id: day, count: dailyMap[day].count, revenue: dailyMap[day].revenue }));

    // Category lookup by menu-item id (fall back to item name for older rows).
    const catById = new Map();
    const catByName = new Map();
    (menuItems || []).forEach(m => {
      if (m.id)   catById.set(m.id, m.category || 'Other');
      if (m.name) catByName.set(m.name, m.category || 'Other');
    });

    // Top items (by quantity ordered) + revenue by category, from the line items.
    const itemQty = {};   // item name -> total quantity
    const catRev  = {};   // category  -> total revenue
    (itemOrders || []).forEach(o => {
      const items = Array.isArray(o.items) ? o.items : [];
      items.forEach(it => {
        const name  = it.name || 'Item';
        const qty   = Number(it.quantity) || 0;
        const price = Number(it.price) || 0;
        itemQty[name] = (itemQty[name] || 0) + qty;
        const cat = catById.get(it.foodItem) || catByName.get(name) || 'Other';
        catRev[cat] = (catRev[cat] || 0) + price * qty;
      });
    });
    const topItems = Object.keys(itemQty)
      .map(name => ({ _id: name, total: itemQty[name] }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 5);
    const categoryRevenue = Object.keys(catRev)
      .map(cat => ({ _id: cat, revenue: catRev[cat] }))
      .sort((a, b) => b.revenue - a.revenue);

    res.json({
      success: true,
      data: {
        stats: { totalOrders, todayOrders, totalRevenue, todayRevenue, totalRequests, pendingRequests },
        topItems,
        dailyOrders,
        categoryRevenue,
        recentOrders: recentOrders || [],
      }
    });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ════════════════════════════════════════════════════════════════════
// SUBSCRIPTION HISTORY (trial + paid plans + invoices)
// ════════════════════════════════════════════════════════════════════
// ── Integrations → HMX ──────────────────────────────────────────────────────
// The hotel makes its own key for HMX (the hotel PMS) here. The key opens the
// read-only feed in routes/integration.js. One live key per hotel: making a new
// one stops the old one at once. The plain key is returned ONCE and only its
// hash is stored. Test keys (TEST-marked orders only) are not made here; they
// are ours, for setting a hotel up.
const { hashKey, newKey, missingColumn } = require('../utils/integrationKeys');
const NEEDS_DB = 'The integration needs a database update first. Please contact support.';

const hmxKeyView = (k) => k && {
  last4: k.token_last4 || null,
  createdAt: k.created_at,
  lastUsedAt: k.last_used_at || null,
};

router.get('/integrations/hmx', MW, async (req, res) => {
  try {
    const { data, error } = await supabase.from('integration_tokens')
      .select('id, mode, token_last4, created_at, last_used_at')
      .eq('hotel_id', req.hotelId).eq('mode', 'live').eq('is_active', true)
      .order('created_at', { ascending: false }).limit(1);
    if (error && missingColumn(error)) return res.json({ success: true, data: { ready: false, key: null, demoUrl: null } });
    if (error) throw error;
    const demo = (process.env.HMX_DEMO_URL || '').trim();
    res.json({
      success: true,
      data: {
        ready: true,
        key: hmxKeyView((data || [])[0]),
        // "Not on HMX? See a demo" — shown only once HMX_DEMO_URL is set.
        demoUrl: demo ? `${demo}${demo.includes('?') ? '&' : '?'}utm_source=stayxpulse&utm_medium=integrations&utm_campaign=hmx_demo&ref=${encodeURIComponent(req.hotelId)}` : null,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

async function retireHmxKeys(hotelId, keepId = null) {
  let q = supabase.from('integration_tokens')
    .update({ is_active: false, revoked_at: new Date().toISOString() })
    .eq('hotel_id', hotelId).eq('mode', 'live').eq('is_active', true);
  if (keepId) q = q.neq('id', keepId);
  return q;
}

// Generate / regenerate. The new key is saved first, then every older live key
// of this hotel stops working at once (a failed save leaves the old key alone).
router.post('/integrations/hmx/key', MW, async (req, res) => {
  try {
    const key = newKey('live');
    const { data, error } = await supabase.from('integration_tokens').insert({
      token: null, token_hash: hashKey(key), token_last4: key.slice(-4),
      hotel_id: req.hotelId, mode: 'live', label: 'HMX (made by the hotel)', is_active: true,
    }).select('id, token_last4, created_at, last_used_at').single();
    if (error && (missingColumn(error) || error.code === '23502')) return res.status(409).json({ success: false, message: NEEDS_DB });
    if (error) throw error;
    const { error: offErr } = await retireHmxKeys(req.hotelId, data.id);
    if (offErr) throw offErr;
    res.json({ success: true, data: { key, info: hmxKeyView(data) } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Switch off: the live key stops working; HMX stops receiving orders.
router.delete('/integrations/hmx/key', MW, async (req, res) => {
  try {
    const { error } = await retireHmxKeys(req.hotelId);
    if (error && missingColumn(error)) return res.status(409).json({ success: false, message: NEEDS_DB });
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── HOTEL PROFILE ────────────────────────────────────────────────────────────
// MW_OPEN, not MW: a hotel whose trial has lapsed must still be able to correct
// its own name/GST — that data feeds the invoice it is about to pay for.

router.get('/profile', MW_OPEN, async (req, res) => {
  try {
    const { data, error } = await supabase.from('hotels')
      .select('id, hotel_name, email, phone, address, gst_number, logo_url, user_id')
      .eq('id', req.hotelId).single();
    if (error) throw error;
    res.json({ success: true, data: {
      id: data.id, hotelName: data.hotel_name, email: data.email, phone: data.phone,
      address: data.address, gstNumber: data.gst_number, logoUrl: data.logo_url, userId: data.user_id,
    }});
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.put('/profile', [...MW_OPEN, logoUpload.single('logo')], async (req, res) => {
  try {
    const { hotelName, phone, address, gstNumber } = req.body;
    if (!hotelName?.trim()) return res.status(400).json({ success: false, message: 'Hotel name is required.' });
    if (!phone?.trim())     return res.status(400).json({ success: false, message: 'Phone number is required.' });
    if (!address?.trim())   return res.status(400).json({ success: false, message: 'Address is required.' });
    // GST is optional; validate only when provided.
    if (gstNumber?.trim() && !isValidGstin(gstNumber)) return res.status(400).json({ success: false, message: 'That GST number is not a valid GSTIN (e.g. 29ABCDE1234F1Z5). Leave it blank if you are not GST-registered.' });

    const update = {
      hotel_name: hotelName.trim(),
      phone: phone.trim(),
      address: address.trim(),
      gst_number: gstNumber?.trim() ? gstNumber.trim().toUpperCase() : null,
    };

    // Only overwrite the logo when a new file was actually sent — saving the
    // form without touching the file input must not wipe the existing one.
    if (req.file) {
      const { url, error: upErr } = await uploadHotelLogo(req.file);
      if (!url) return res.status(502).json({ success: false, message: `Logo upload failed: ${upErr || 'unknown error'}` });
      update.logo_url = url;
    }

    const { data, error } = await supabase.from('hotels').update(update)
      .eq('id', req.hotelId).select().single();
    if (error) throw error;

    // The email/invoice name comes from users.name, so keep them in step.
    await supabase.from('users').update({ name: update.hotel_name }).eq('hotel_id', req.hotelId).eq('role', 'hoteladmin');

    res.json({ success: true, message: 'Profile updated.', data: {
      id: data.id, hotelName: data.hotel_name, email: data.email, phone: data.phone,
      address: data.address, gstNumber: data.gst_number, logoUrl: data.logo_url,
    }});
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.get('/subscription', MW_OPEN, async (req, res) => {
  try {
    // Deliberately NO nested plans(...) embed. That relationship join throws
    // whenever PostgREST cannot resolve the hotels->plans FK (it broke after the
    // FK was recreated in migration 001), and a throw here blanked the whole
    // Subscription page — showing "Inactive / no history" even on an active
    // trial. Plan names are resolved with a plain follow-up lookup instead.
    const { data: hotel, error: hErr } = await supabase
      .from('hotels')
      .select('subscription_status, trial_start_date, trial_end_date, plan_valid_from, plan_valid_to, current_plan_id')
      .eq('id', req.hotelId)
      .single();
    if (hErr) throw hErr;

    const { data: payments, error: pErr } = await supabase
      .from('payments')
      .select('id, amount, payment_id, invoice_number, valid_from, valid_to, paid_at, plan_id')
      .eq('hotel_id', req.hotelId)
      .order('valid_from', { ascending: false });
    if (pErr) throw pErr;

    // One lookup for every plan id referenced, then stitch names in.
    const planIds = [...new Set([hotel.current_plan_id, ...(payments || []).map(p => p.plan_id)].filter(Boolean))];
    let planMap = {};
    if (planIds.length) {
      const { data: plans } = await supabase.from('plans').select('id, name, price').in('id', planIds);
      planMap = Object.fromEntries((plans || []).map(p => [p.id, p]));
    }

    const hotelOut = { ...hotel, plans: planMap[hotel.current_plan_id] || null };
    const paymentsOut = (payments || []).map(p => ({ ...p, plans: planMap[p.plan_id] ? { name: planMap[p.plan_id].name } : null }));

    res.json({ success: true, data: { hotel: hotelOut, payments: paymentsOut } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ════════════════════════════════════════════════════════════════════
// GUEST LANDING PAGE (public)
// ════════════════════════════════════════════════════════════════════
router.get('/guest/:qrToken', async (req, res) => {
  try {
    const { data: room, error: roomError } = await supabase.from('rooms').select('*, hotels(*)').eq('qr_token', req.params.qrToken).eq('is_active', true).single();
    if (roomError || !room) return res.status(404).json({ success: false, message: 'Invalid or inactive QR code.' });

    const hotel = room.hotels;
    let { data: foodItems } = await supabase.from('food_items').select('*').eq('hotel_id', hotel.id).eq('is_available', true).order('category').order('sort_order');
    foodItems = foodItems || [];

    // Russian guests get the menu translated. Each item is translated once by
    // Claude and cached on the row (name_ru/description_ru/category_ru); later
    // views reuse the cache. A translation failure falls back to English, so
    // the menu never breaks over it.
    const lang = String(req.query.lang || 'en').toLowerCase();
    if (lang === 'ru') {
      const missing = foodItems.filter(i => !i.name_ru);
      // Guard against a stampede: many Russian guests hitting an untranslated
      // menu at once would each fire a separate (billed) Opus call and
      // double-write the same rows. Only one translation per hotel runs at a
      // time; concurrent loads serve English and pick up the cache next time.
      if (missing.length && !translatingHotels.has(hotel.id)) {
        translatingHotels.add(hotel.id);
        try {
          const { translateItemsToRu } = require('../utils/translateMenu');
          // Never let the guest block on a slow model call — Vercel would 504
          // and GuestLanding renders any failure as "Invalid QR Code". Cap the
          // wait; on timeout the guest gets English and the cache fills for the
          // next view.
          const tr = await Promise.race([
            translateItemsToRu(missing),
            new Promise(resolve => setTimeout(() => resolve(new Map()), 12000)),
          ]);
          if (tr.size) {
            await Promise.all([...tr.entries()].map(([id, t]) =>
              supabase.from('food_items').update({ name_ru: t.name_ru, description_ru: t.description_ru, category_ru: t.category_ru }).eq('id', id)
            ));
            foodItems = foodItems.map(i => tr.has(i.id) ? { ...i, ...tr.get(i.id) } : i);
          }
        } finally {
          translatingHotels.delete(hotel.id);
        }
      }
    }

    const pick = (item) => lang === 'ru'
      ? { ...item, name: item.name_ru || item.name, description: item.description_ru || item.description, category: item.category_ru || item.category }
      : item;

    const menu = {};
    foodItems.forEach(raw => {
      const item = pick(raw);
      if (!menu[item.category]) menu[item.category] = [];
      menu[item.category].push(item);
    });

    // Room-service options:
    //  • hotel manages its own list (has seeded the standard set) → show exactly
    //    its ACTIVE options;
    //  • hotel only added extras (legacy) → built-in defaults + its active extras;
    //  • hotel never touched it → built-in defaults.
    const isResto = room.kind === 'restaurant';
    const { data: allSvc } = isResto ? { data: null } : await supabase.from('service_options')
      .select('icon, label, is_active, is_default').eq('hotel_id', hotel.id)
      .order('is_default', { ascending: false }).order('sort_order', { ascending: true }).order('created_at', { ascending: true });
    const defaults = require('../utils/defaultServices');
    let serviceOptions;
    if (isResto) {
      serviceOptions = [];                 // a restaurant table has no room services
    } else if (!allSvc || allSvc.length === 0) {
      serviceOptions = defaults;
    } else {
      const active = allSvc.filter(r => r.is_active).map(r => ({ icon: r.icon, label: r.label }));
      serviceOptions = allSvc.some(r => r.is_default) ? active : [...defaults, ...active];
    }

    // Occupancy check (hotels.occupancy_check_enabled, default off): only when the
    // switch is ON does the answer carry `ordering`, so every other hotel's page
    // gets exactly the same answer as before. allowed:false ⇒ the page says
    // "Please contact reception" up front (the POSTs refuse too).
    const extra = {};
    if (hotel.occupancy_check_enabled === true && !isResto) {
      const gate = await occupancyGate(room, true);
      extra.ordering = gate.allowed ? { allowed: true, reason: gate.reason }
        : { allowed: false, reason: gate.reason, code: ROOM_NOT_OCCUPIED, message: MSG_ORDER, serviceMessage: MSG_SERVICE };
    }

    // `active` tells the guest page whether this hotel's subscription is live.
    // When false, the page shows a "temporarily unavailable" notice and the
    // order/request POSTs below also refuse — ordering stops until the hotel pays.
    res.json({ success: true, data: { ...extra, active: isHotelSubActive(hotel), hotel: { _id: hotel.id, hotelName: hotel.hotel_name, phone: hotel.phone, logoUrl: hotel.logo_url }, room: { _id: room.id, number: room.number, type: room.type, kind: isResto ? 'restaurant' : 'room', outletName: isResto ? (room.outlet_name || null) : null, tableNo: isResto ? (room.table_no || null) : null, wifiSsid: isResto ? null : (room.wifi_ssid || null), wifiPassword: isResto ? null : (room.wifi_password || null) }, menu, serviceOptions, kitchen: kitchenStatus(hotel) } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/guest/:qrToken/order', async (req, res) => {
  try {
    const { data: room, error } = await supabase.from('rooms').select('*').eq('qr_token', req.params.qrToken).eq('is_active', true).single();
    if (error || !room) return res.status(404).json({ success: false, message: 'Invalid QR' });

    // Subscription gate: once a hotel's trial/plan has lapsed, guests can no
    // longer place food orders (the hotel's dashboard is already blocked).
    // Read ONLY the subscription columns here — these always exist. (This query
    // used to also pull the kitchen-hours columns; if a kitchen column was
    // missing the whole query failed and the gate wrongly read the hotel as
    // inactive, blocking food orders while service requests — which use this
    // same lean query — kept working. Keep the two reads separate.)
    const { data: subH, error: subErr } = await supabase.from('hotels')
      .select('subscription_status, plan_valid_to, trial_end_date').eq('id', room.hotel_id).single();
    // Block ONLY when we actually read the hotel and it is genuinely lapsed — a
    // transient query error must not masquerade as "inactive" and refuse orders.
    if (!subErr && subH && !isHotelSubActive(subH)) {
      return res.status(403).json({ success: false, code: 'HOTEL_INACTIVE',
        message: 'Online ordering is temporarily unavailable right now. Please contact the front desk.' });
    }
    // Kitchen hours gate: outside serving hours, no new food orders. Read
    // defensively and in its OWN query — if migration 015/016 hasn't run yet
    // (columns absent) the kitchen is simply treated as open rather than
    // breaking ordering. A failure here can never block an order.
    let kh = null;
    try {
      ({ data: kh } = await supabase.from('hotels')
        .select('kitchen_hours_enabled, kitchen_slots, kitchen_open, kitchen_close').eq('id', room.hotel_id).single());
    } catch (_) { /* kitchen columns absent ⇒ treat kitchen as open */ }
    const ks = kitchenStatus(kh || {});
    if (ks.enabled && !ks.isOpen) {
      const windows = (ks.slots || []).map(s => `${s.open}–${s.close}`).join(', ');
      return res.status(403).json({ success: false, code: 'KITCHEN_CLOSED',
        message: `The kitchen is currently closed. Food ordering is open ${windows || `${ks.open}–${ks.close}`}.` });
    }
    // Occupancy gate (room QRs only; off unless the hotel's switch is on; any
    // missing/stale/empty data or error ⇒ allowed, as before).
    const occ = await occupancyGate(room);
    if (!occ.allowed) {
      return res.status(403).json({ success: false, code: ROOM_NOT_OCCUPIED, message: MSG_ORDER });
    }

    const { items, guestNote = '' } = req.body;
    if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ success: false, message: 'No items in order' });
    if (items.length > 50) return res.status(400).json({ success: false, message: 'Too many items in one order.' });

    // NEVER trust the price or name the browser sends — re-read both from the
    // menu, scoped to this room's hotel, or a guest could order at any price.
    const ids = [...new Set(items.map(i => i.foodItem).filter(Boolean))];
    if (ids.length === 0) return res.status(400).json({ success: false, message: 'No valid items in order' });

    const { data: menuItems, error: menuError } = await supabase
      .from('food_items').select('id, name, price, is_available')
      .eq('hotel_id', room.hotel_id).in('id', ids);
    if (menuError) throw menuError;

    const byId = new Map((menuItems || []).map(m => [m.id, m]));
    const priced = [];
    for (const i of items) {
      const m = byId.get(i.foodItem);
      if (!m) return res.status(400).json({ success: false, message: 'One of the items is no longer on the menu.' });
      if (!m.is_available) return res.status(400).json({ success: false, message: `"${m.name}" is currently unavailable.` });
      const quantity = Math.floor(Number(i.quantity));
      if (!Number.isFinite(quantity) || quantity < 1 || quantity > 99)
        return res.status(400).json({ success: false, message: 'Invalid quantity.' });
      priced.push({ foodItem: m.id, name: m.name, price: Number(m.price), quantity });
    }

    const totalAmount = priced.reduce((sum, i) => sum + i.price * i.quantity, 0);
    const isResto = room.kind === 'restaurant';
    const insert = {
      hotel_id: room.hotel_id, room_id: room.id, room_number: room.number, items: priced, total_amount: totalAmount, guest_note: String(guestNote).slice(0, 500),
    };
    if (isResto) {
      // Restaurant table QR: the order carries the restaurant's name, the table
      // and this phone's id (My Orders / Cancel: one table serves many parties).
      insert.order_type = 'restaurant';
      insert.outlet_name = room.outlet_name || null;
      insert.table_no = room.table_no || null;
      insert.guest_device = guestDevice(req.body.device);
    }
    // Audit (store only): requester IP + browser, and for room QRs the phone's
    // random id too. Dropped automatically if the columns are not there yet.
    const audit = requesterFields(req);
    if (!isResto) audit.guest_device = guestDevice(req.body.device);
    const { data: order, error: orderError } = await insertWithAudit('food_orders', insert, audit);
    if (orderError) throw orderError;
    // Push to the hotel's Android devices AFTER the insert succeeds. Awaited but
    // error-safe by contract (never throws) — so a push problem can't fail the
    // order. Awaiting matters on Vercel: a fire-and-forget promise can be killed
    // when the lambda returns.
    await sendPushToHotel(room.hotel_id, isResto ? {
      title: `StayXPulse — New Resto Order · Table ${room.table_no || '?'}`,
      body: `${room.outlet_name || 'Restaurant'} · Table ${room.table_no || '?'} — ₹${totalAmount}`,
      data: { type: 'food_order', id: order.id, route: '/hotel/food-orders' },
    } : {
      title: 'StayXPulse — New Food Order',
      body: `Room ${room.number} — ₹${totalAmount}`,
      data: { type: 'food_order', id: order.id, route: '/hotel/food-orders' },
    });
    await maybeTrialActivated(room.hotel_id, 'food_orders');
    res.status(201).json({ success: true, data: forGuest(order, isResto ? 'keep' : 'null'), message: 'Order placed successfully!' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.post('/guest/:qrToken/service', async (req, res) => {
  try {
    const { data: room, error } = await supabase.from('rooms').select('*').eq('qr_token', req.params.qrToken).eq('is_active', true).single();
    if (error || !room) return res.status(404).json({ success: false, message: 'Invalid QR' });
    if (room.kind === 'restaurant') return res.status(400).json({ success: false, message: 'Service requests are for rooms only.' });

    // Subscription gate: lapsed hotels can't take new service requests either.
    const { data: subH, error: subErr } = await supabase.from('hotels')
      .select('subscription_status, plan_valid_to, trial_end_date').eq('id', room.hotel_id).single();
    // Block ONLY when we actually read the hotel and it is genuinely lapsed — a
    // transient query error must not masquerade as "inactive" and refuse requests.
    if (!subErr && subH && !isHotelSubActive(subH)) {
      return res.status(403).json({ success: false, code: 'HOTEL_INACTIVE',
        message: 'Service requests are temporarily unavailable right now. Please contact the front desk.' });
    }
    // Occupancy gate (same rule as food orders).
    const occ = await occupancyGate(room);
    if (!occ.allowed) {
      return res.status(403).json({ success: false, code: ROOM_NOT_OCCUPIED, message: MSG_SERVICE });
    }

    const { type, note = '', scheduledFor } = req.body;
    if (!type || typeof type !== 'string' || !type.trim()) return res.status(400).json({ success: false, message: 'Request type required' });

    const insert = {
      hotel_id: room.hotel_id, room_id: room.id, room_number: room.number,
      type: type.trim().slice(0, 100), note: String(note).slice(0, 500),
    };
    // Optional scheduled moment (e.g. a wake-up call). Accept only a valid date
    // that is not absurdly far out (guard against a bad client clock).
    if (scheduledFor) {
      const when = new Date(scheduledFor);
      const ok = !isNaN(when.getTime()) && when.getTime() < Date.now() + 7 * 86400000;
      if (ok) insert.scheduled_for = when.toISOString();
    }

    const { data: sr, error: srError } = await insertWithAudit('service_requests', insert,
      { ...requesterFields(req), guest_device: guestDevice(req.body.device) });
    if (srError) throw srError;
    await sendPushToHotel(room.hotel_id, {
      title: 'StayXPulse — Service Request',
      body: `Room ${room.number}: ${insert.type}`,
      data: { type: 'service_request', id: sr.id, route: '/hotel/service-requests' },
    });
    await maybeTrialActivated(room.hotel_id, 'service_requests');
    res.status(201).json({ success: true, data: forGuest(sr, 'drop'), message: 'Request submitted!' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.get('/guest/:qrToken/orders', async (req, res) => {
  try {
    const { data: room, error } = await supabase.from('rooms').select('*').eq('qr_token', req.params.qrToken).eq('is_active', true).single();
    if (error || !room) return res.status(404).json({ success: false, message: 'Invalid QR' });

    // Only show this guest's activity since the later of: the daily
    // 12:00-noon-IST reset, or a manual "clear guest view" the admin triggered
    // on this room (checkout/turnover). Both are ISO-8601 UTC, so a string
    // comparison picks the more recent one correctly.
    const dayCut = dailyResetCutoffIso();
    const cutoff = room.guest_cleared_at && room.guest_cleared_at > dayCut ? room.guest_cleared_at : dayCut;
    // Restaurant QR: every table shares the QR, so a phone sees only the orders it placed itself.
    if (room.kind === 'restaurant') {
      const device = guestDevice(req.query.device);
      const { data: mine } = device
        ? await supabase.from('food_orders').select('*').eq('room_id', room.id).eq('guest_device', device).gte('created_at', cutoff).order('created_at', { ascending: false }).limit(20)
        : { data: [] };
      res.set('Cache-Control', 'no-store');
      const shapedR = (mine || []).map(o => ({ ...forGuest(o), guest_device: undefined, order_number: orderShortCode(o.id), can_cancel: (o.status || 'pending') === 'pending' }));
      return res.json({ success: true, data: { orders: shapedR, requests: [] } });
    }
    const [{ data: orders }, { data: requests }] = await Promise.all([
      supabase.from('food_orders').select('*').eq('room_id', room.id).gte('created_at', cutoff).order('created_at', { ascending: false }).limit(20),
      supabase.from('service_requests').select('*').eq('room_id', room.id).gte('created_at', cutoff).order('created_at', { ascending: false }).limit(20),
    ]);
    // Never cache the guest history: the noon-IST cutoff is time-sensitive, so a
    // stale cached copy could keep showing yesterday's items past the reset.
    res.set('Cache-Control', 'no-store');
    // order_number = the same SX-… code the hotel's POS shows; can_cancel = only while still "pending"
    const shaped = (orders || []).map(o => ({ ...forGuest(o, 'null'), order_number: orderShortCode(o.id), can_cancel: (o.status || 'pending') === 'pending' }));
    res.json({ success: true, data: { orders: shaped, requests: (requests || []).map(r => forGuest(r, 'drop')) } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// ── Guest cancels their own food order ──────────────────────────────────────
// Only while the order is still "pending". Once the kitchen has it — the hotel's
// POS printed the KOT (HMX moves the order to "preparing" BEFORE it prints, see
// POST /api/integration/food-orders/:id/status) or staff set Preparing here —
// the guest is told it can no longer be cancelled. The update itself is guarded
// on status = 'pending', so a cancel and a KOT at the same instant cannot both
// win: exactly one of them changes the row.
router.post('/guest/:qrToken/orders/:orderId/cancel', async (req, res) => {
  try {
    const { data: room, error } = await supabase.from('rooms').select('id, hotel_id, number, guest_cleared_at, kind, outlet_name, table_no').eq('qr_token', req.params.qrToken).eq('is_active', true).single();
    if (error || !room) return res.status(404).json({ success: false, message: 'Invalid QR' });
    if (!/^[0-9a-f-]{36}$/i.test(req.params.orderId)) return res.status(404).json({ success: false, message: 'Order not found.' });
    // the same orders the guest can see on this room's page (since the noon reset / last "clear guest view")
    const dayCut = dailyResetCutoffIso();
    const cutoff = room.guest_cleared_at && room.guest_cleared_at > dayCut ? room.guest_cleared_at : dayCut;
    let oq = supabase.from('food_orders').select('id, status, total_amount, created_at, table_no')
      .eq('id', req.params.orderId).eq('room_id', room.id).gte('created_at', cutoff);
    // Restaurant QR: only the phone that placed the order may cancel it
    const isResto = room.kind === 'restaurant';
    if (isResto) {
      const device = guestDevice(req.body?.device || req.query.device);
      if (!device) return res.status(404).json({ success: false, message: 'Order not found.' });
      oq = oq.eq('guest_device', device);
    }
    const { data: o, error: oErr } = await oq.maybeSingle();
    if (oErr) throw oErr;
    if (!o) return res.status(404).json({ success: false, message: 'Order not found.' });
    const refuse = (status) => res.status(409).json({ success: false, code: 'CANNOT_CANCEL', status,
      message: status === 'delivered' ? 'This order has already been delivered, so it cannot be cancelled.'
        : status === 'cancelled' ? 'This order is already cancelled.'
        : 'This order cannot be cancelled now: it has already gone to the kitchen.' });
    const cur = o.status || 'pending';
    if (cur !== 'pending') return refuse(cur);
    const { data: upd, error: uErr } = await supabase.from('food_orders')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', o.id).eq('room_id', room.id).eq('status', 'pending').select('id, status').maybeSingle();
    if (uErr) throw uErr;
    if (!upd) {
      // someone moved it first (the KOT printed a moment ago): say what it is now
      const { data: now } = await supabase.from('food_orders').select('status').eq('id', o.id).maybeSingle();
      return refuse((now && now.status) || 'preparing');
    }
    await logStatusEvent(req, 'food', { id: o.id, hotelId: room.hotel_id, from: 'pending', to: 'cancelled',
      actor: { type: 'guest', device: guestDevice(req.body?.device || req.query.device) } });
    await sendPushToHotel(room.hotel_id, {
      title: isResto ? 'StayXPulse — Resto Order Cancelled by Guest' : 'StayXPulse — Order Cancelled by Guest',
      body: isResto
        ? `${room.outlet_name || 'Restaurant'} · Table ${o.table_no || room.table_no || '?'} cancelled ${orderShortCode(o.id)} (₹${o.total_amount})`
        : `Room ${room.number} cancelled ${orderShortCode(o.id)} (₹${o.total_amount})`,
      data: { type: 'food_order', id: o.id, route: '/hotel/food-orders' },
    });
    res.json({ success: true, data: { id: o.id, status: 'cancelled' }, message: 'Order cancelled.' });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

module.exports = router;
