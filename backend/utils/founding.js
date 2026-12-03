// ── Founding-hotel offer, done-for-you setup item, one-time trial extension ──
// Owner decisions 2026-12-03. Everything here is behind FOUNDING_OFFER_ENABLED
// (off unless exactly "true"). With the flag off every exported entry point
// returns early WITHOUT touching the database, so the app behaves exactly as
// before. With the flag on but migration 030 not yet run, every DB read/write
// degrades to "offer not available" instead of throwing (same pattern as the
// sge code for migrations 024/026).
//
// No auto-renew anywhere: nothing here stores a card, mandate or token. A
// "locked price" only means the amount we ASK for when the founding hotel
// itself pays for its next year.

const FOUNDING_LIMIT = 10;

// One-time done-for-you setup. GST-INCLUSIVE, exactly like plan prices
// (gstCalc.js: "Plan prices are TAX-INCLUSIVE"): the hotel pays ₹1,999 in total,
// of which 18% GST is the slice computeGst(1999) returns (₹304.93 IGST /
// ₹1,694.07 taxable for an inter-state or unregistered buyer).
const SETUP_PRICE = 1999;
const SETUP_ITEM = {
  title: 'StayXPulse - Done-for-you setup (one-time)',
  subtitle: 'One-time service: rooms, QR codes and menu set up for you',
};

// Trial extension: a trial that is still running and still at its ORIGINAL
// 7-day length becomes 14 days from signup, once, when the hotel has set up at
// least MIN_ROOMS room QRs and MIN_MENU_ITEMS menu items.
// Chosen: 1 room (not 3). Small homestays and guest houses have 2–5 rooms, and
// the point of the rule is "the hotel has really started using it", which one
// working room QR plus a real menu already shows. Restaurant-table QRs
// (rooms.kind = 'restaurant') do not count as rooms.
const TRIAL_ORIGINAL_DAYS = 7;
const TRIAL_EXTENDED_DAYS = 14;
const MIN_ROOMS = 1;
const MIN_MENU_ITEMS = 5;
// trial_end_date is computed in JS a few ms before trial_start_date gets its DB
// default; allow generous slack but nowhere near the old 14-day trials.
const ORIGINAL_LENGTH_SLACK_MS = 6 * 3600 * 1000;

const DAY = 86400000;

const enabled = () => process.env.FOUNDING_OFFER_ENABLED === 'true';

// True when a Supabase/PostgREST error means "migration 030 not run yet".
const missingSchema = (err) => !!err && /column|schema cache|does not exist|founding_|setup_|product|trial_extended_at|PGRST20[0-9]|42P01|42703/i.test(`${err.code || ''} ${err.message || ''}`);

// Lazy so tests can inject a fake client and so requiring this module never
// creates a client by itself.
const db = () => require('./supabase');

// ── Pure helpers (unit-tested) ──────────────────────────────────────────────

// Is the hotel "still subscribed" right now? (active paid plan, not lapsed)
const isSubscribed = (hotel, now = Date.now()) =>
  !!hotel && hotel.subscription_status === 'active' && !!hotel.plan_valid_to &&
  new Date(hotel.plan_valid_to).getTime() > now;

// The yearly amount to charge a founding hotel renewing the SAME plan while
// still subscribed; null = charge the normal price.
const lockedYearlyAmount = ({ hotel, slot, planId, cycle, now = Date.now() }) => {
  if (!slot || cycle !== 'yearly') return null;
  if (slot.released_at) return null;
  if (String(slot.plan_id) !== String(planId)) return null;
  if (!isSubscribed(hotel, now)) return null;
  const p = Number(slot.locked_price);
  return Number.isFinite(p) && p >= 1 ? p : null;
};

// Trial-extension decision. Returns { trialEndDate } or { skip: reason }.
const trialExtensionDecision = (hotel, { rooms, menuItems }, now = Date.now()) => {
  if (!hotel) return { skip: 'no_hotel' };
  if (hotel.subscription_status !== 'trial') return { skip: 'not_on_trial' };
  if (hotel.trial_extended_at) return { skip: 'already_extended' };
  if (!hotel.trial_end_date) return { skip: 'no_trial_end' };
  const end = new Date(hotel.trial_end_date).getTime();
  if (!(end > now)) return { skip: 'trial_expired' };          // expired trials are NOT revived
  const startIso = hotel.trial_start_date || hotel.created_at;
  if (!startIso) return { skip: 'no_trial_start' };
  const start = new Date(startIso).getTime();
  const length = end - start;
  if (Math.abs(length - TRIAL_ORIGINAL_DAYS * DAY) > ORIGINAL_LENGTH_SLACK_MS) return { skip: 'not_original_7_day_trial' };
  if ((rooms || 0) < MIN_ROOMS) return { skip: 'needs_rooms' };
  if ((menuItems || 0) < MIN_MENU_ITEMS) return { skip: 'needs_menu' };
  return { trialEndDate: new Date(start + TRIAL_EXTENDED_DAYS * DAY).toISOString() };
};

// ── DB-backed helpers ────────────────────────────────────────────────────────

// Live founding slots (null when unknown / migration missing).
const liveSlotCount = async () => {
  const { count, error } = await db().from('founding_slots')
    .select('*', { count: 'exact', head: true }).is('released_at', null);
  if (error) return null;
  return count || 0;
};

const slotForHotel = async (hotelId) => {
  const { data, error } = await db().from('founding_slots')
    .select('slot_no, plan_id, locked_price, setup_included, created_at, released_at')
    .eq('hotel_id', hotelId).is('released_at', null).maybeSingle();
  if (error) return null;
  return data || null;
};

const setupForHotel = async (hotelId) => {
  const { data, error } = await db().from('hotels')
    .select('setup_included, setup_status, setup_requested_at, trial_extended_at')
    .eq('id', hotelId).maybeSingle();
  if (error) return null;
  return data || null;
};

// What the hotel dashboard / upgrade page shows. Flag off → { enabled:false }
// with no DB call at all.
const offerFor = async (hotelId) => {
  if (!enabled()) return { enabled: false };
  try {
    const live = await liveSlotCount();
    if (live == null) return { enabled: false, reason: 'not_ready' };   // migration 030 missing
    const slot  = hotelId ? await slotForHotel(hotelId) : null;
    const setup = hotelId ? await setupForHotel(hotelId) : null;
    return {
      enabled: true,
      limit: FOUNDING_LIMIT,
      slotsLeft: Math.max(0, FOUNDING_LIMIT - live),
      setupPrice: SETUP_PRICE,
      setupGstInclusive: true,
      founding: slot ? { slotNo: slot.slot_no, planId: slot.plan_id, lockedPrice: slot.locked_price, since: slot.created_at } : null,
      setupIncluded: !!setup?.setup_included,
      setupStatus: setup?.setup_status || null,
      trialExtended: !!setup?.trial_extended_at,
    };
  } catch (_) {
    return { enabled: false, reason: 'error' };
  }
};

// One-time 7 → 14 day trial extension. Safe to call any number of times: the
// UPDATE is a compare-and-set on (status trial, trial_extended_at IS NULL, the
// exact trial_end_date we read), so it can only ever apply once.
const maybeExtendTrial = async (hotelId) => {
  if (!enabled() || !hotelId) return { skip: 'disabled' };
  try {
    const sb = db();
    const { data: hotel, error } = await sb.from('hotels')
      .select('id, subscription_status, trial_start_date, trial_end_date, created_at, trial_extended_at')
      .eq('id', hotelId).maybeSingle();
    if (error || !hotel) return { skip: missingSchema(error) ? 'not_ready' : 'no_hotel' };

    // Cheap exits before counting.
    const pre = trialExtensionDecision(hotel, { rooms: MIN_ROOMS, menuItems: MIN_MENU_ITEMS });
    if (pre.skip) return pre;

    const [{ count: rooms }, { count: menuItems }] = await Promise.all([
      sb.from('rooms').select('*', { count: 'exact', head: true }).eq('hotel_id', hotelId).eq('kind', 'room'),
      sb.from('food_items').select('*', { count: 'exact', head: true }).eq('hotel_id', hotelId),
    ]);
    const d = trialExtensionDecision(hotel, { rooms, menuItems });
    if (d.skip) return d;

    const { data: upd, error: uErr } = await sb.from('hotels')
      .update({ trial_end_date: d.trialEndDate, trial_extended_at: new Date().toISOString() })
      .eq('id', hotelId).eq('subscription_status', 'trial')
      .is('trial_extended_at', null).eq('trial_end_date', hotel.trial_end_date)
      .select('id');
    if (uErr) return { skip: missingSchema(uErr) ? 'not_ready' : 'update_failed' };
    if (!upd || !upd.length) return { skip: 'lost_race' };
    return { extended: true, trialEndDate: d.trialEndDate };
  } catch (_) {
    return { skip: 'error' };
  }
};

// ── Checkout helpers used by routes/payment.js ──────────────────────────────

// Which product the checkout is for. Flag off → always 'plan' (a 'setup'
// request is ignored, so the request is handled exactly as before).
const productOf = (body) => (enabled() && body && body.product === 'setup') ? 'setup' : 'plan';

// Extra payment_orders columns for a PLAN order. Flag off → {} (insert is
// byte-for-byte the old one). Yearly orders made while the offer is on are
// marked founding_eligible: the DB trigger then gives free setup and, while
// slots remain, a founding slot.
const planOrderExtras = (cycle) => (enabled() ? { product: 'plan', founding_eligible: cycle === 'yearly' } : {});

// Yearly price for this hotel: the locked founding price when it applies,
// otherwise the normal price. Flag off / no slot / migration missing → normal.
const yearlyAmountFor = async ({ hotel, planId, cycle, normalAmount }) => {
  if (!enabled() || cycle !== 'yearly' || !hotel) return normalAmount;
  try {
    const slot = await slotForHotel(hotel.id);
    const locked = lockedYearlyAmount({ hotel, slot, planId, cycle });
    return locked != null ? locked : normalAmount;
  } catch (_) { return normalAmount; }
};

// Can this hotel buy the paid setup? Not when setup is already included or
// already requested/done.
const canBuySetup = (setupRow) => !!setupRow && !setupRow.setup_included && !setupRow.setup_status;

// plan_id is NOT NULL on payment_orders/payments, so a setup order carries the
// hotel's current plan, else the cheapest active plan (reporting only; a setup
// payment never changes the hotel's plan or expiry).
const setupPlanId = async (hotel) => {
  if (hotel && hotel.current_plan_id) return hotel.current_plan_id;
  const { data } = await db().from('plans').select('id').eq('is_active', true)
    .order('price', { ascending: true }).limit(1).maybeSingle();
  return data ? data.id : null;
};

// Turn a PAID setup order into a payments row + "setup requested" on the
// hotel. Never touches subscription_status / plan / expiry. Idempotent: the
// UNIQUE payments.payment_id insert is the claim, exactly like plan activation.
const activateSetupOrder = async ({ order, txnid, gatewayPaymentId, gateway = 'easebuzz', source = 'callback' }) => {
  const sb = db();
  const paymentRef = gatewayPaymentId || txnid;
  const nowIso = new Date().toISOString();

  const finish = async () => {
    await sb.from('hotels')
      .update({ setup_status: 'requested', setup_requested_at: nowIso })
      .eq('id', order.hotel_id).is('setup_status', null);
    await sb.from('payment_orders')
      .update({ gateway_payment_id: gatewayPaymentId || order.gateway_payment_id || null, status: 'paid', paid_at: nowIso, valid_from: nowIso, valid_to: nowIso })
      .eq('id', order.id).neq('status', 'paid');
  };

  const { data: existing } = await sb.from('payments').select('id, invoice_number').eq('payment_id', paymentRef).maybeSingle();
  if (existing) { await finish(); return { ok: true, already: true, invoiceNumber: existing.invoice_number, order, product: 'setup' }; }

  const { data: payment, error } = await sb.from('payments').insert({
    hotel_id: order.hotel_id, plan_id: order.plan_id, amount: order.amount,
    payment_id: paymentRef, gateway, txnid,
    valid_from: nowIso, valid_to: nowIso,          // one-time item: no access period
    product: 'setup', notes: 'Done-for-you setup (one-time)',
  }).select().single();
  if (error) {
    if (String(error.code) === '23505') {
      const { data: w } = await sb.from('payments').select('invoice_number').eq('payment_id', paymentRef).maybeSingle();
      await finish();
      return { ok: true, already: true, invoiceNumber: w && w.invoice_number, order, product: 'setup' };
    }
    return { ok: false, reason: error.message };
  }
  await finish();
  console.log(`🛠 Setup paid via ${source}: hotel=${order.hotel_id} txnid=${txnid} payment=${paymentRef} invoice=${payment.invoice_number}`);
  return { ok: true, already: false, invoiceNumber: payment.invoice_number, order, product: 'setup' };
};

// Super-admin hotel list: extra fields, only with the flag on.
const adminFields = (h, slotByHotel = {}) => (enabled() ? {
  setupStatus: h.setup_status || null,
  setupIncluded: !!h.setup_included,
  trialExtendedAt: h.trial_extended_at || null,
  foundingSlot: slotByHotel[h.id] != null ? slotByHotel[h.id] : null,
} : {});

const liveSlotsByHotel = async (hotelIds) => {
  if (!enabled() || !hotelIds || !hotelIds.length) return {};
  try {
    const { data, error } = await db().from('founding_slots').select('hotel_id, slot_no').in('hotel_id', hotelIds).is('released_at', null);
    if (error) return {};
    return Object.fromEntries((data || []).map(r => [r.hotel_id, r.slot_no]));
  } catch (_) { return {}; }
};

module.exports = {
  FOUNDING_LIMIT, SETUP_PRICE, SETUP_ITEM, TRIAL_ORIGINAL_DAYS, TRIAL_EXTENDED_DAYS, MIN_ROOMS, MIN_MENU_ITEMS,
  enabled, missingSchema, isSubscribed, lockedYearlyAmount, trialExtensionDecision,
  liveSlotCount, slotForHotel, setupForHotel, offerFor, maybeExtendTrial,
  productOf, planOrderExtras, yearlyAmountFor, canBuySetup, setupPlanId, activateSetupOrder,
  adminFields, liveSlotsByHotel,
};
