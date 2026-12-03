// Founding offer / setup item / trial extension (branch sxp-founding-20261204).
// Run: cd backend && npm test   (node:test, no network, no real database —
// the supabase client, auth, gateway, invoice and email modules are faked).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const http = require('http');

const fake = require('./helpers/fakeSupabase');

// ── module fakes (must be installed before anything requires them) ──────────
const stub = (rel, exports) => {
  const file = require.resolve(path.join(__dirname, '..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
let testUser = null;
const gatewayCalls = [];
stub('utils/supabase', fake.client);
stub('middleware/auth', {
  protect: (req, _res, next) => { req.user = testUser; next(); },
  authorize: () => (_req, _res, next) => next(),
});
stub('utils/easebuzz', {
  ENV: 'test',
  isConfigured: () => true,
  initiatePayment: async (p) => { gatewayCalls.push(p); return { paymentUrl: `https://testpay.example/pay/${p.txnid}` }; },
  verifyResponse: () => true,
  retrieveTransaction: async () => ({ msg: [] }),
});
stub('utils/invoice', { generateInvoicePDF: async () => Buffer.from('pdf'), generateOrderRecordPDF: async () => Buffer.from('pdf') });
stub('utils/email', { sendPaymentSuccessEmail: async () => {} });
stub('utils/sge', {
  enqueue: async () => {}, partyOf: () => ({}), attributionOf: () => ({}), toPaise: (r) => Math.round(r * 100), taxPaiseFromGross: () => 0,
});

const founding = require('../utils/founding');
const { activateSubscription } = require('../utils/activateSubscription');
const { computeGst } = require('../utils/gstCalc');

const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();
const ON  = () => { process.env.FOUNDING_OFFER_ENABLED = 'true'; };
const OFF = () => { delete process.env.FOUNDING_OFFER_ENABLED; };

const PLAN_S = { id: 'plan-starter', name: 'Starter', price: 499, max_rooms: 10, is_active: true };
const PLAN_G = { id: 'plan-growth',  name: 'Growth',  price: 999, max_rooms: 30, is_active: true };
const hotel = (over = {}) => ({
  id: 'h1', hotel_name: 'Test Stay', email: 't@example.com', phone: '9999999999', address: 'x',
  subscription_status: 'trial', current_plan_id: null, plan_valid_to: null,
  trial_start_date: iso(Date.now() - 2 * DAY), trial_end_date: iso(Date.now() + 5 * DAY),
  created_at: iso(Date.now() - 2 * DAY), trial_extended_at: null,
  setup_included: false, setup_status: null, setup_requested_at: null, ...over,
});

// ════════════════ flag OFF: nothing new happens, no DB call ════════════════
test('flag off: every entry point returns early without touching the DB', async () => {
  OFF(); fake.reset({ hotels: [hotel()] });
  assert.deepEqual(await founding.offerFor('h1'), { enabled: false });
  assert.deepEqual(await founding.maybeExtendTrial('h1'), { skip: 'disabled' });
  assert.equal(founding.productOf({ product: 'setup' }), 'plan');
  assert.deepEqual(founding.planOrderExtras('yearly'), {});
  assert.equal(await founding.yearlyAmountFor({ hotel: hotel(), planId: 'plan-starter', cycle: 'yearly', normalAmount: 4790 }), 4790);
  assert.deepEqual(await founding.liveSlotsByHotel(['h1']), {});
  assert.deepEqual(founding.adminFields(hotel()), {});
  assert.deepEqual(fake.state.calls, [], 'no supabase .from() call at all');
});

test('flag is off unless exactly "true"', () => {
  for (const v of [undefined, '', '1', 'TRUE', 'yes', 'on']) {
    if (v === undefined) delete process.env.FOUNDING_OFFER_ENABLED; else process.env.FOUNDING_OFFER_ENABLED = v;
    assert.equal(founding.enabled(), false, String(v));
  }
  ON(); assert.equal(founding.enabled(), true); OFF();
});

// ════════════════ (a) founding price lock ════════════════
test('lockedYearlyAmount: only yearly, same plan, live slot, still subscribed', () => {
  const now = Date.now();
  const active = hotel({ subscription_status: 'active', plan_valid_to: iso(now + 100 * DAY) });
  const slot = { plan_id: 'plan-starter', locked_price: 4790, released_at: null };
  assert.equal(founding.lockedYearlyAmount({ hotel: active, slot, planId: 'plan-starter', cycle: 'yearly' }), 4790);
  assert.equal(founding.lockedYearlyAmount({ hotel: active, slot, planId: 'plan-starter', cycle: 'monthly' }), null);
  assert.equal(founding.lockedYearlyAmount({ hotel: active, slot, planId: 'plan-growth', cycle: 'yearly' }), null);
  assert.equal(founding.lockedYearlyAmount({ hotel: active, slot: { ...slot, released_at: iso(now) }, planId: 'plan-starter', cycle: 'yearly' }), null);
  const lapsed = hotel({ subscription_status: 'active', plan_valid_to: iso(now - DAY) });
  assert.equal(founding.lockedYearlyAmount({ hotel: lapsed, slot, planId: 'plan-starter', cycle: 'yearly' }), null, 'lapsed → normal price');
  assert.equal(founding.lockedYearlyAmount({ hotel: active, slot: null, planId: 'plan-starter', cycle: 'yearly' }), null);
});

test('offerFor (flag on): counter = 10 − live slots; founding badge data; missing table → not ready', async () => {
  ON();
  fake.reset({
    hotels: [hotel({ subscription_status: 'active', setup_included: true, setup_status: 'requested' })],
    founding_slots: [
      { hotel_id: 'h1', slot_no: 1, plan_id: 'plan-starter', locked_price: 4790, setup_included: true, created_at: iso(Date.now()), released_at: null },
      { hotel_id: 'h2', slot_no: 2, plan_id: 'plan-starter', locked_price: 4790, released_at: null },
      { hotel_id: 'h3', slot_no: 3, plan_id: 'plan-starter', locked_price: 4790, released_at: iso(Date.now()) },  // refunded, released
    ],
  });
  const o = await founding.offerFor('h1');
  assert.equal(o.enabled, true);
  assert.equal(o.limit, 10);
  assert.equal(o.slotsLeft, 8);
  assert.equal(o.founding.slotNo, 1);
  assert.equal(o.founding.lockedPrice, 4790);
  assert.equal(o.setupIncluded, true);
  assert.equal(o.setupStatus, 'requested');
  assert.equal(o.setupPrice, 1999);

  fake.reset({ hotels: [hotel()] }, { missingCols: { founding_slots: ['released_at'] } });
  assert.deepEqual(await founding.offerFor('h1'), { enabled: false, reason: 'not_ready' });
  OFF();
});

// ════════════════ (b) setup item: price + GST treatment ════════════════
test('setup price is ₹1,999 GST-inclusive, the same treatment as plan prices', () => {
  assert.equal(founding.SETUP_PRICE, 1999);
  const inter = computeGst(1999, '');           // unregistered / other state → IGST
  assert.equal(inter.gross, 1999);
  assert.equal(inter.igst, 304.93);
  assert.equal(inter.taxable, 1694.07);
  const intra = computeGst(1999, '09ABCDE1234F1Z5'); // Uttar Pradesh buyer → CGST + SGST
  assert.equal(intra.cgst, intra.sgst);
  assert.equal(Math.round((intra.taxable + intra.cgst + intra.sgst) * 100), 199900);
});

test('activateSubscription(setup order): payments row product=setup, setup requested, plan/expiry untouched, idempotent', async () => {
  ON();
  const h = hotel({ subscription_status: 'active', current_plan_id: 'plan-starter', plan_valid_to: iso(Date.now() + 20 * DAY) });
  fake.reset({
    hotels: [h], plans: [PLAN_S],
    payment_orders: [{ id: 'o1', txnid: 'SXP1setup', hotel_id: 'h1', plan_id: 'plan-starter', cycle: 'monthly', amount: 1999, status: 'created', product: 'setup', founding_eligible: false }],
  });
  const r1 = await activateSubscription({ txnid: 'SXP1setup', gatewayPaymentId: 'E1', source: 'test' });
  assert.equal(r1.ok, true); assert.equal(r1.already, false); assert.equal(r1.product, 'setup');
  const r2 = await activateSubscription({ txnid: 'SXP1setup', gatewayPaymentId: 'E1', source: 'webhook' });
  assert.equal(r2.ok, true); assert.equal(r2.already, true);

  const pays = fake.state.tables.payments;
  assert.equal(pays.length, 1, 'exactly one payments row');
  assert.equal(pays[0].product, 'setup');
  assert.equal(pays[0].amount, 1999);
  const after = fake.state.tables.hotels[0];
  assert.equal(after.setup_status, 'requested');
  assert.equal(after.subscription_status, 'active');
  assert.equal(after.plan_valid_to, h.plan_valid_to, 'expiry not extended by a setup payment');
  assert.equal(after.current_plan_id, 'plan-starter');
  assert.equal(fake.state.tables.payment_orders[0].status, 'paid');
  OFF();
});

test('activateSubscription(plan order, flag off): unchanged — extends plan, no setup fields written', async () => {
  OFF();
  fake.reset({
    hotels: [hotel()], plans: [PLAN_S],
    payment_orders: [{ id: 'o2', txnid: 'SXP2', hotel_id: 'h1', plan_id: 'plan-starter', cycle: 'yearly', amount: 4790, status: 'created' }],
  });
  const r = await activateSubscription({ txnid: 'SXP2', gatewayPaymentId: 'E2', source: 'test' });
  assert.equal(r.ok, true);
  const hh = fake.state.tables.hotels[0];
  assert.equal(hh.subscription_status, 'active');
  assert.equal(hh.current_plan_id, 'plan-starter');
  assert.ok(new Date(hh.plan_valid_to) - Date.now() > 364 * DAY);
  assert.equal(hh.setup_status, null);
  assert.equal('product' in fake.state.tables.payments[0], false, 'payments insert has no new column');
});

// ════════════════ (c) trial extension ════════════════
test('trialExtensionDecision: rules', () => {
  const now = Date.now();
  const start = now - 2 * DAY;
  const t7 = hotel({ trial_start_date: iso(start), trial_end_date: iso(start + 7 * DAY) });
  const ok = founding.trialExtensionDecision(t7, { rooms: 1, menuItems: 5 }, now);
  assert.equal(ok.trialEndDate, iso(start + 14 * DAY), 'signup + 14 days');
  assert.equal(founding.trialExtensionDecision(t7, { rooms: 0, menuItems: 9 }, now).skip, 'needs_rooms');
  assert.equal(founding.trialExtensionDecision(t7, { rooms: 3, menuItems: 4 }, now).skip, 'needs_menu');
  assert.equal(founding.trialExtensionDecision({ ...t7, trial_extended_at: iso(now) }, { rooms: 1, menuItems: 5 }, now).skip, 'already_extended');
  assert.equal(founding.trialExtensionDecision({ ...t7, subscription_status: 'active' }, { rooms: 1, menuItems: 5 }, now).skip, 'not_on_trial');
  assert.equal(founding.trialExtensionDecision({ ...t7, subscription_status: 'expired' }, { rooms: 1, menuItems: 5 }, now).skip, 'not_on_trial');
  const old14 = hotel({ trial_start_date: iso(start), trial_end_date: iso(start + 14 * DAY) });
  assert.equal(founding.trialExtensionDecision(old14, { rooms: 5, menuItems: 50 }, now).skip, 'not_original_7_day_trial', 'old 14-day trials untouched');
  const expired = hotel({ trial_start_date: iso(now - 9 * DAY), trial_end_date: iso(now - 2 * DAY) });
  assert.equal(founding.trialExtensionDecision(expired, { rooms: 5, menuItems: 50 }, now).skip, 'trial_expired', 'expired trials are not revived');
  // JS sets trial_end a few ms before the DB default sets trial_start
  const jitter = hotel({ trial_start_date: iso(start + 40), trial_end_date: iso(start + 7 * DAY) });
  assert.ok(founding.trialExtensionDecision(jitter, { rooms: 1, menuItems: 5 }, now).trialEndDate);
});

test('maybeExtendTrial (flag on): extends once; restaurant tables do not count; migration missing → no crash', async () => {
  ON();
  const start = Date.now() - DAY;
  const h = hotel({ trial_start_date: iso(start), trial_end_date: iso(start + 7 * DAY) });
  const menu = Array.from({ length: 5 }, (_, i) => ({ id: `f${i}`, hotel_id: 'h1' }));
  fake.reset({ hotels: [h], rooms: [{ id: 'r1', hotel_id: 'h1', kind: 'restaurant' }], food_items: menu });
  assert.equal((await founding.maybeExtendTrial('h1')).skip, 'needs_rooms', 'a restaurant table is not a room');

  fake.state.tables.rooms.push({ id: 'r2', hotel_id: 'h1', kind: 'room' });
  const r = await founding.maybeExtendTrial('h1');
  assert.equal(r.extended, true);
  assert.equal(fake.state.tables.hotels[0].trial_end_date, iso(start + 14 * DAY));
  assert.ok(fake.state.tables.hotels[0].trial_extended_at);
  assert.equal((await founding.maybeExtendTrial('h1')).skip, 'already_extended', 'never twice');

  fake.reset({ hotels: [h] }, { missingCols: { hotels: ['trial_extended_at'] } });
  assert.equal((await founding.maybeExtendTrial('h1')).skip, 'not_ready');
  OFF();
});

// ════════════════ routes: /api/payments/initiate and /offer ════════════════
const OLD_ORDER_KEYS = [
  'hotel_id', 'plan_id', 'cycle', 'amount', 'txnid', 'gateway', 'status', 'customer_ip', 'user_agent',
  'terms_accepted', 'terms_accepted_at', 'policy_version', 'initiated_at',
  'billing_name', 'billing_company', 'billing_email', 'billing_phone', 'billing_country', 'billing_address1',
  'billing_address2', 'billing_city', 'billing_state', 'billing_pincode', 'order_notes',
].sort();
const BILLING = { firstName: 'A', lastName: 'B', address1: 'Street 1', city: 'Noida', state: 'Uttar Pradesh', pincode: '201301', phone: '9876543210', email: 'a@example.com' };

let server, base;
test.before(async () => {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/payments', require('../routes/payment'));
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/payments`;
});
test.after(() => new Promise(r => server.close(r)));

const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
const get  = (p) => fetch(base + p).then(async r => ({ status: r.status, body: await r.json() }));

test('route, flag off: yearly order row has exactly the old columns and the normal price', async () => {
  OFF(); testUser = { hotel: { id: 'h1' } };
  fake.reset({ hotels: [hotel()], plans: [PLAN_S] });
  const r = await post('/initiate', { planId: 'plan-starter', cycle: 'yearly', termsAccepted: true, billing: BILLING });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const o = fake.state.tables.payment_orders[0];
  assert.deepEqual(Object.keys(o).filter(k => k !== 'id').sort(), OLD_ORDER_KEYS);
  assert.equal(o.amount, Math.round(499 * 12 * 0.8));   // 4790
  assert.match(o.txnid, /^SXP/);
  assert.deepEqual(Object.keys(r.body.data).sort(), ['amount', 'cycle', 'paymentUrl', 'planName', 'txnid']);
});

test('route, flag off: product=setup is ignored (needs planId exactly as before)', async () => {
  OFF(); testUser = { hotel: { id: 'h1' } };
  fake.reset({ hotels: [hotel()], plans: [PLAN_S] });
  const r = await post('/initiate', { product: 'setup', termsAccepted: true, billing: BILLING });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /planId and cycle/);
  assert.equal((fake.state.tables.payment_orders || []).length, 0);
});

test('route, flag off: GET /offer → enabled:false and no DB call', async () => {
  OFF(); testUser = { hotel: { id: 'h1' } };
  fake.reset({ hotels: [hotel()] });
  const r = await get('/offer');
  assert.deepEqual(r.body, { success: true, data: { enabled: false } });
  assert.deepEqual(fake.state.calls, []);
});

test('route, flag on: yearly order is founding-eligible; founding renewal uses the locked price', async () => {
  ON(); testUser = { hotel: { id: 'h1' } };
  fake.reset({ hotels: [hotel()], plans: [PLAN_S], founding_slots: [] });
  let r = await post('/initiate', { planId: 'plan-starter', cycle: 'yearly', termsAccepted: true, billing: BILLING });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let o = fake.state.tables.payment_orders[0];
  assert.equal(o.product, 'plan'); assert.equal(o.founding_eligible, true); assert.equal(o.amount, 4790);

  r = await post('/initiate', { planId: 'plan-starter', cycle: 'monthly', termsAccepted: true, billing: BILLING });
  o = fake.state.tables.payment_orders[1];
  assert.equal(o.founding_eligible, false, 'monthly never takes a founding slot');

  // founding hotel, still subscribed, plan price later raised to 599 → still pays 4790
  fake.reset({
    hotels: [hotel({ subscription_status: 'active', current_plan_id: 'plan-starter', plan_valid_to: iso(Date.now() + 30 * DAY) })],
    plans: [{ ...PLAN_S, price: 599 }],
    founding_slots: [{ hotel_id: 'h1', slot_no: 1, plan_id: 'plan-starter', locked_price: 4790, released_at: null }],
  });
  r = await post('/initiate', { planId: 'plan-starter', cycle: 'yearly', termsAccepted: true, billing: BILLING });
  assert.equal(fake.state.tables.payment_orders[0].amount, 4790);
  r = await post('/initiate', { planId: 'plan-growth', cycle: 'yearly', termsAccepted: true, billing: BILLING });
  assert.equal(r.status, 404, 'unknown plan in this fixture'); // growth not in plans → normal path
  OFF();
});

test('route, flag on: setup checkout = ₹1,999, SXP txnid prefix, product marker; blocked when already included', async () => {
  ON(); testUser = { hotel: { id: 'h1' } };
  fake.reset({ hotels: [hotel()], plans: [PLAN_G, PLAN_S] });
  const r = await post('/initiate', { product: 'setup', termsAccepted: true, billing: BILLING });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const o = fake.state.tables.payment_orders[0];
  assert.equal(o.product, 'setup'); assert.equal(o.amount, 1999); assert.match(o.txnid, /^SXP/);
  assert.equal(o.plan_id, 'plan-starter', 'cheapest active plan for the NOT NULL plan_id');
  assert.equal(r.body.data.product, 'setup');

  fake.reset({ hotels: [hotel({ setup_included: true, setup_status: 'requested' })], plans: [PLAN_S] });
  const r2 = await post('/initiate', { product: 'setup', termsAccepted: true, billing: BILLING });
  assert.equal(r2.status, 409);
  OFF();
});

test('route, flag on but migration 030 not run: plan checkout still works, setup says not available, /offer off', async () => {
  ON(); testUser = { hotel: { id: 'h1' } };
  const miss = { missingCols: { payment_orders: ['product', 'founding_eligible'], hotels: ['setup_included', 'setup_status', 'setup_requested_at', 'trial_extended_at'], founding_slots: ['released_at'] } };
  fake.reset({ hotels: [hotel()], plans: [PLAN_S] }, miss);
  const r = await post('/initiate', { planId: 'plan-starter', cycle: 'yearly', termsAccepted: true, billing: BILLING });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(Object.keys(fake.state.tables.payment_orders[0]).filter(k => k !== 'id').sort(), OLD_ORDER_KEYS);
  const s = await post('/initiate', { product: 'setup', termsAccepted: true, billing: BILLING });
  assert.equal(s.status, 503);
  const off = await get('/offer');
  assert.equal(off.body.data.enabled, false);
  OFF();
});

test('super-admin fields only with the flag on', () => {
  OFF(); assert.deepEqual(founding.adminFields(hotel({ setup_status: 'requested' }), { h1: 3 }), {});
  ON();
  assert.deepEqual(founding.adminFields(hotel({ setup_status: 'requested', setup_included: true }), { h1: 3 }),
    { setupStatus: 'requested', setupIncluded: true, trialExtendedAt: null, foundingSlot: 3 });
  OFF();
});
