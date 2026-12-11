// HMX owns FOOD order status (branch feat/hmx-only-food-status, 2026-12-11).
// Run: cd backend && npm test   (node:test, no network, no real database).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const http = require('http');
const express = require('express');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-only';
process.env.CRON_SECRET = 'cron-test-secret';
const fake = require('./helpers/fakeSupabase');

const stub = (rel, exports) => {
  const file = require.resolve(path.join(__dirname, '..', rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
let testUser = null;
const pushes = [];
stub('utils/supabase', fake.client);
stub('middleware/auth', {
  protect: (req, _res, next) => { req.user = testUser; next(); },
  authorize: () => (_req, _res, next) => next(),
});
stub('utils/push', { sendPushToHotel: async (h, p) => { pushes.push({ h, ...p }); }, vapidPublicKey: () => null });
stub('utils/sge', { enqueue: async () => {}, partyOf: () => ({}), attributionOf: () => ({}) });
stub('utils/integrationKeys', {
  findKey: async (k) => (k === 'live-key-WZ01' ? { id: 'key-live', hotelId: 'H1', mode: 'live' }
    : k === 'live-key-OTH1' ? { id: 'key-oth', hotelId: 'H2', mode: 'live' } : null),
  touchKey: () => {},
  hashKey: (k) => 'h' + k, newKey: () => 'sxp_live_x', missingColumn: () => false,
});

const lockMod = require('../utils/hmxFoodLock');
const { decideFoodLock, HMX_FRESH_MS } = lockMod;

const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const U = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;

// ── 1. pure decision ───────────────────────────────────────────────────────
test('decision: switch off / not exactly true → unlocked', () => {
  assert.deepEqual(decideFoodLock({ enabled: false, lastSeen: iso(NOW), now: NOW }), { locked: false, reason: 'off' });
  assert.equal(decideFoodLock({ enabled: undefined, lastSeen: iso(NOW), now: NOW }).locked, false);
  assert.equal(decideFoodLock({ enabled: 'true', lastSeen: iso(NOW), now: NOW }).locked, false);
});
test('decision: on + HMX seen ≤15 min → locked; >15 min / never / garbage → unlocked (fail-open)', () => {
  assert.equal(HMX_FRESH_MS, 15 * 60 * 1000);
  assert.deepEqual(decideFoodLock({ enabled: true, lastSeen: iso(NOW - 60_000), now: NOW }), { locked: true, reason: 'hmx' });
  assert.equal(decideFoodLock({ enabled: true, lastSeen: iso(NOW - 14 * 60_000), now: NOW }).locked, true);
  assert.deepEqual(decideFoodLock({ enabled: true, lastSeen: iso(NOW - 16 * 60_000), now: NOW }), { locked: false, reason: 'hmx_quiet' });
  assert.deepEqual(decideFoodLock({ enabled: true, lastSeen: null, now: NOW }), { locked: false, reason: 'hmx_not_seen' });
  assert.equal(decideFoodLock({ enabled: true, lastSeen: 'garbage', now: NOW }).locked, false);
});

// ── 2. routes against the in-memory database ───────────────────────────────
const ACTIVE = { subscription_status: 'active', plan_valid_to: iso(NOW + 30 * 86400000), trial_end_date: null };
const O_ROOM = U(1), O_TABLE = U(2), O_OTHER = U(3), O_ROOM2 = U(4), O_ROOM3 = U(5);
const baseTables = (over = {}) => ({
  hotels: [
    { id: 'H1', hotel_name: 'Wenzet', ...ACTIVE, hmx_owns_food_status: true, occupancy_check_enabled: false, kitchen_hours_enabled: false },
    { id: 'H2', hotel_name: 'Other', ...ACTIVE, hmx_owns_food_status: false, occupancy_check_enabled: false, kitchen_hours_enabled: false },
  ],
  users: [
    { id: 'U1', name: 'W', email: 'w@example.test', role: 'hoteladmin', hotel_id: 'H1', is_active: true },
    { id: 'U2', name: 'O', email: 'o@example.test', role: 'hoteladmin', hotel_id: 'H2', is_active: true },
  ],
  integration_tokens: [
    { id: 'key-live', hotel_id: 'H1', mode: 'live', is_active: true, last_used_at: iso(Date.now() - 50_000) },
    { id: 'key-old', hotel_id: 'H1', mode: 'live', is_active: false, last_used_at: iso(Date.now() - 1000) },
  ],
  rooms: [
    { id: 'R102', hotel_id: 'H1', number: '102', qr_token: 'qr-102', is_active: true, kind: 'room' },
    { id: 'RT1', hotel_id: 'H1', number: 'Kitchen · Table 1', qr_token: 'qr-t1', is_active: true, kind: 'restaurant', outlet_name: 'Kitchen', table_no: '1' },
    { id: 'X101', hotel_id: 'H2', number: '101', qr_token: 'qr-x101', is_active: true, kind: 'room' },
  ],
  food_orders: [
    { id: O_ROOM, hotel_id: 'H1', room_id: 'R102', room_number: '102', items: [], total_amount: 350, status: 'pending', guest_note: '', created_at: iso(Date.now() - 60_000), updated_at: null, reminder_count: 0 },
    { id: O_TABLE, hotel_id: 'H1', room_id: 'RT1', room_number: 'Kitchen · Table 1', order_type: 'restaurant', outlet_name: 'Kitchen', table_no: '1', guest_device: 'gDEVICE1234567890', items: [], total_amount: 200, status: 'pending', guest_note: '', created_at: iso(Date.now() - 60_000), updated_at: null },
    { id: O_OTHER, hotel_id: 'H2', room_id: 'X101', room_number: '101', items: [], total_amount: 20, status: 'pending', guest_note: '', created_at: iso(Date.now() - 60_000), updated_at: null },
    { id: O_ROOM2, hotel_id: 'H1', room_id: 'R102', room_number: '102', items: [], total_amount: 120, status: 'pending', guest_note: '', created_at: iso(Date.now() - 60_000), updated_at: null },
    { id: O_ROOM3, hotel_id: 'H1', room_id: 'R102', room_number: '102', items: [], total_amount: 90, status: 'pending', guest_note: '', created_at: iso(Date.now() - 60_000), updated_at: null },
  ],
  service_requests: [
    { id: 'S1', hotel_id: 'H1', room_id: 'R102', room_number: '102', type: 'Room Cleaning', status: 'pending', created_at: iso(Date.now() - 60_000), reminder_count: 0 },
  ],
  food_items: [], service_options: [], food_order_status_events: [], service_request_status_events: [], room_occupancy: [],
  ...over,
});
const hotelRow = (id) => fake.state.tables.hotels.find(h => h.id === id);
const asStaff = (hid) => { testUser = { id: hid === 'H1' ? 'U1' : 'U2', email: 'x@example.test', role: 'hoteladmin', hotel: hotelRow(hid) }; };
const fo = (id) => fake.state.tables.food_orders.find(o => o.id === id);

let base, server;
test.before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../routes/auth'));
  app.use('/api/hotel', require('../routes/hotel'));
  app.use('/api/integration', require('../routes/integration'));
  app.use('/api/cron', require('../routes/cron'));
  server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => new Promise(r => server.close(r)));

const call = async (method, url, body, headers = {}) => {
  const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch (_) { /* not json */ }
  return { status: res.status, json, text };
};
const staffPatch = (id, status) => call('PATCH', `/api/hotel/food-orders/${id}/status`, { status });
const HMX = { Authorization: 'Bearer live-key-WZ01' };
const hmxStatus = (id, status) => call('POST', `/api/integration/food-orders/${id}/status`, { status }, HMX);

test('switch OFF hotel: staff food status change works exactly as before; no lock lookup; list says unlocked', async () => {
  fake.reset(baseTables()); asStaff('H2');
  const p = await staffPatch(O_OTHER, 'preparing');
  assert.equal(p.status, 200);
  assert.equal(p.json.data.status, 'preparing');
  assert.equal(fake.state.calls.includes('integration_tokens'), false, 'switch off → no extra DB call');
  const d = await staffPatch(O_OTHER, 'delivered');
  assert.equal(d.status, 200);
  const g = await call('GET', '/api/hotel/food-orders');
  assert.equal(g.status, 200);
  assert.deepEqual(g.json.statusLock, { locked: false, by: null, reason: 'off' });
  assert.ok(Array.isArray(g.json.data) && 'pendingCount' in g.json && 'total' in g.json, 'old keys kept');
});

test('switch ON + HMX alive: every staff food status change refused 409 STATUS_MANAGED_BY_HMX; order untouched; no event', async () => {
  fake.reset(baseTables()); asStaff('H1');
  for (const st of ['preparing', 'delivered', 'cancelled', 'pending']) {
    const p = await staffPatch(O_ROOM, st);
    assert.equal(p.status, 409, st);
    assert.equal(p.json.success, false);
    assert.equal(p.json.code, 'STATUS_MANAGED_BY_HMX');
    assert.match(p.json.message, /^Status is managed in HMX/);
  }
  assert.equal(fo(O_ROOM).status, 'pending');
  assert.equal(fo(O_ROOM).updated_at, null);
  assert.equal(fake.state.tables.food_order_status_events.length, 0);
  // the lock runs before any order read: a made-up id gets the same 409 and no food_orders call
  fake.state.calls.length = 0;
  const ghost = await staffPatch('00000000-0000-4000-8000-000000000000', 'cancelled');
  assert.equal(ghost.status, 409);
  assert.equal(fake.state.calls.includes('food_orders'), false);
  // invalid status still 400 (unchanged validation)
  assert.equal((await staffPatch(O_ROOM, 'eaten')).status, 400);
  const g = await call('GET', '/api/hotel/food-orders');
  assert.deepEqual(g.json.statusLock, { locked: true, by: 'hmx', reason: 'hmx' });
  assert.equal(g.json.data.length, 4, 'staff still see the food orders');
});

test('switch ON: RESTAURANT TABLE food order is locked too (HMX sends its status)', async () => {
  fake.reset(baseTables()); asStaff('H1');
  const p = await staffPatch(O_TABLE, 'delivered');
  assert.equal(p.status, 409);
  assert.equal(fo(O_TABLE).status, 'pending');
  assert.equal((await hmxStatus(O_TABLE, 'preparing')).json.changed, true);
  assert.equal(fo(O_TABLE).status, 'preparing');
});

test('switch ON: SERVICE REQUEST update by staff still works (room service / cleaning unchanged)', async () => {
  fake.reset(baseTables()); asStaff('H1');
  const a = await call('PATCH', '/api/hotel/service-requests/S1/status', { status: 'in-progress' });
  assert.equal(a.status, 200);
  assert.equal(a.json.data.status, 'in-progress');
  const b = await call('PATCH', '/api/hotel/service-requests/S1/status', { status: 'completed' });
  assert.equal(b.status, 200);
  assert.equal(fake.state.tables.service_requests[0].status, 'completed');
});

test('switch ON: HMX key status calls still work (KOT → preparing, checkout → delivered, POS cancel → cancelled)', async () => {
  fake.reset(baseTables()); asStaff('H1');
  const k = await hmxStatus(O_ROOM, 'preparing');
  assert.equal(k.status, 200); assert.equal(k.json.changed, true); assert.equal(fo(O_ROOM).status, 'preparing');
  const d = await hmxStatus(O_ROOM, 'delivered');
  assert.equal(d.json.changed, true); assert.equal(fo(O_ROOM).status, 'delivered');
  const c = await hmxStatus(O_ROOM2, 'cancelled');
  assert.equal(c.json.changed, true); assert.equal(fo(O_ROOM2).status, 'cancelled');
  // still forward-only, other hotel isolated
  assert.equal((await hmxStatus(O_ROOM, 'preparing')).json.changed, false);
  assert.equal((await hmxStatus(O_OTHER, 'preparing')).status, 404);
  // staff still refused after HMX moved it
  assert.equal((await staffPatch(O_ROOM, 'pending')).status, 409);
  assert.equal(fo(O_ROOM).status, 'delivered');
});

test('switch ON: guest self-cancel while Pending unchanged; after HMX KOT (preparing) refused; KOT handshake both orders', async () => {
  fake.reset(baseTables()); asStaff('H1');
  const c = await call('POST', `/api/hotel/guest/qr-102/orders/${O_ROOM}/cancel`, {});
  assert.equal(c.status, 200);
  assert.equal(fo(O_ROOM).status, 'cancelled');
  // handshake: guest cancelled first → HMX's "preparing" says cancelled, so HMX drops it from the cart
  const h1 = await hmxStatus(O_ROOM, 'preparing');
  assert.deepEqual(h1.json, { ok: true, changed: false, status: 'cancelled' });
  // handshake: KOT first → preparing; guest cancel now refused
  const h2 = await hmxStatus(O_ROOM2, 'preparing');
  assert.equal(h2.json.changed, true);
  const c2 = await call('POST', `/api/hotel/guest/qr-102/orders/${O_ROOM2}/cancel`, {});
  assert.equal(c2.status, 409);
  assert.equal(c2.json.code, 'CANNOT_CANCEL');
  // restaurant table guest cancel (own phone) still works while pending
  const t = await call('POST', `/api/hotel/guest/qr-t1/orders/${O_TABLE}/cancel`, { device: 'gDEVICE1234567890' });
  assert.equal(t.status, 200);
});

test('fail-open: HMX key not used for >15 min, no live key, key table error → staff can update as before', async () => {
  fake.reset(baseTables({ integration_tokens: [{ id: 'key-live', hotel_id: 'H1', mode: 'live', is_active: true, last_used_at: iso(Date.now() - 16 * 60_000) }] }));
  asStaff('H1');
  assert.equal((await staffPatch(O_ROOM, 'preparing')).status, 200);
  assert.equal((await call('GET', '/api/hotel/food-orders')).json.statusLock.reason, 'hmx_quiet');
  fake.reset(baseTables({ integration_tokens: [{ id: 'key-live', hotel_id: 'H1', mode: 'live', is_active: true, last_used_at: iso(Date.now() - 14 * 60_000) }] }));
  asStaff('H1');
  assert.equal((await staffPatch(O_ROOM, 'preparing')).status, 409, '14 min → still locked');
  fake.reset(baseTables({ integration_tokens: [] })); asStaff('H1');
  assert.equal((await staffPatch(O_ROOM, 'preparing')).status, 200);
  fake.reset(baseTables(), { missingTables: ['integration_tokens'] }); asStaff('H1');
  assert.equal((await staffPatch(O_ROOM, 'preparing')).status, 200);
  // a retired key that was used recently does not count; only test-mode use does not count
  fake.reset(baseTables({ integration_tokens: [
    { id: 'k-old', hotel_id: 'H1', mode: 'live', is_active: false, last_used_at: iso(Date.now()) },
    { id: 'k-test', hotel_id: 'H1', mode: 'test', is_active: true, last_used_at: iso(Date.now()) },
  ] })); asStaff('H1');
  assert.equal((await staffPatch(O_ROOM, 'delivered')).status, 200);
});

test('migration 032 NOT run (column absent): staff status change works as before', async () => {
  const t = baseTables(); t.hotels.forEach(h => delete h.hmx_owns_food_status);
  fake.reset(t); asStaff('H1');
  assert.equal((await staffPatch(O_ROOM, 'preparing')).status, 200);
  assert.equal((await call('GET', '/api/hotel/food-orders')).json.statusLock.locked, false);
});

test('HMX sync feed (GET /integration/food-orders) unchanged for a switch-ON hotel', async () => {
  fake.reset(baseTables());
  const r = await call('GET', '/api/integration/food-orders', null, HMX);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.orders.map(o => o.id).sort(), [O_ROOM, O_TABLE, O_ROOM2, O_ROOM3].sort());
  assert.equal(r.json.orders.find(o => o.id === O_TABLE).order_type, 'restaurant');
});

test('reminders: a pending order on a switch-ON hotel is still re-pushed; stops once HMX moves it', async () => {
  const old = iso(Date.now() - 5 * 60_000);
  fake.reset(baseTables({ food_orders: [
    { id: O_ROOM, hotel_id: 'H1', room_id: 'R102', room_number: '102', total_amount: 350, status: 'pending', guest_note: '', created_at: old, reminder_count: 0, last_reminded_at: null },
  ], service_requests: [] }));
  pushes.length = 0;
  const K = { 'x-cron-key': 'cron-test-secret' };
  const r1 = await call('POST', '/api/cron/order-reminders', null, K);
  assert.equal(r1.json.foodSent, 1);
  assert.equal(pushes.filter(p => p.h === 'H1').length, 1);
  await hmxStatus(O_ROOM, 'preparing');
  fo(O_ROOM).last_reminded_at = old;   // due again by time
  const r2 = await call('POST', '/api/cron/order-reminders', null, K);
  assert.equal(r2.json.foodSent, 0, 'no reminder once HMX set preparing');
});

test('/api/auth/me exposes hmxOwnsFoodStatus (true for ON hotel, false for others)', async () => {
  fake.reset(baseTables());
  const jwt = require('jsonwebtoken');
  const me = async (id) => (await call('GET', '/api/auth/me', null, { Authorization: `Bearer ${jwt.sign({ id }, process.env.JWT_SECRET)}` })).json;
  assert.equal((await me('U1')).user.hotel.hmxOwnsFoodStatus, true);
  assert.equal((await me('U2')).user.hotel.hmxOwnsFoodStatus, false);
});
