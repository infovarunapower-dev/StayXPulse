// Room occupancy gate + audit trail (branch feat/occupancy-audit, 2026-12-10).
// Run: cd backend && npm test   (node:test, no network, no real database).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const http = require('http');
const express = require('express');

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
stub('utils/push', { sendPushToHotel: async (h, p) => { pushes.push(p); }, vapidPublicKey: () => null });
stub('utils/sge', { enqueue: async () => {}, partyOf: () => ({}), attributionOf: () => ({}) });
stub('utils/integrationKeys', {
  findKey: async (k) => (k === 'live-key-WZ01' ? { id: 'key-live', hotelId: 'H1', mode: 'live' }
    : k === 'test-key-WZ02' ? { id: 'key-test', hotelId: 'H1', mode: 'test' }
    : k === 'live-key-OTH1' ? { id: 'key-oth', hotelId: 'H2', mode: 'live' } : null),
  touchKey: () => {},
});

const { decideOccupancy, normRoom } = require('../utils/occupancy');

const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const FRESH = { rooms: ['102', '103', ' 207 '], received_at: iso(NOW - 60_000) };

// ── 1. pure decision ───────────────────────────────────────────────────────
test('decision: switch off → allow (whatever the data says)', () => {
  assert.deepEqual(decideOccupancy({ enabled: false, roomKind: 'room', roomNumber: '206', sync: FRESH, now: NOW }), { allowed: true, reason: 'off' });
  assert.equal(decideOccupancy({ enabled: undefined, roomKind: 'room', roomNumber: '206', sync: FRESH, now: NOW }).allowed, true);
  assert.equal(decideOccupancy({ enabled: 'true', roomKind: 'room', roomNumber: '206', sync: FRESH, now: NOW }).allowed, true);
});
test('decision: on + fresh + room occupied → allow', () => {
  assert.deepEqual(decideOccupancy({ enabled: true, roomKind: 'room', roomNumber: '102', sync: FRESH, now: NOW }), { allowed: true, reason: 'occupied' });
  assert.equal(decideOccupancy({ enabled: true, roomKind: 'room', roomNumber: '207', sync: FRESH, now: NOW }).allowed, true, 'spaces trimmed');
  assert.equal(decideOccupancy({ enabled: true, roomKind: undefined, roomNumber: ' 103', sync: FRESH, now: NOW }).allowed, true);
});
test('decision: on + fresh + room empty → refuse', () => {
  assert.deepEqual(decideOccupancy({ enabled: true, roomKind: 'room', roomNumber: '206', sync: FRESH, now: NOW }), { allowed: false, reason: 'not_occupied' });
});
test('decision: stale data (>15 min) → allow; 14 min → still checked', () => {
  const stale = { ...FRESH, received_at: iso(NOW - 16 * 60_000) };
  assert.deepEqual(decideOccupancy({ enabled: true, roomKind: 'room', roomNumber: '206', sync: stale, now: NOW }), { allowed: true, reason: 'stale' });
  const ok = { ...FRESH, received_at: iso(NOW - 14 * 60_000) };
  assert.equal(decideOccupancy({ enabled: true, roomKind: 'room', roomNumber: '206', sync: ok, now: NOW }).allowed, false);
  const future = { ...FRESH, received_at: iso(NOW + 10 * 60_000) };
  assert.equal(decideOccupancy({ enabled: true, roomKind: 'room', roomNumber: '206', sync: future, now: NOW }).reason, 'stale');
});
test('decision: empty set / no data / bad data → allow', () => {
  assert.deepEqual(decideOccupancy({ enabled: true, roomKind: 'room', roomNumber: '206', sync: { rooms: [], received_at: iso(NOW) }, now: NOW }), { allowed: true, reason: 'empty' });
  assert.equal(decideOccupancy({ enabled: true, roomKind: 'room', roomNumber: '206', sync: { rooms: ['', '  '], received_at: iso(NOW) }, now: NOW }).reason, 'empty');
  assert.equal(decideOccupancy({ enabled: true, roomKind: 'room', roomNumber: '206', sync: null, now: NOW }).reason, 'no_data');
  assert.equal(decideOccupancy({ enabled: true, roomKind: 'room', roomNumber: '206', sync: { rooms: 'x', received_at: iso(NOW) }, now: NOW }).reason, 'empty');
  assert.equal(decideOccupancy({ enabled: true, roomKind: 'room', roomNumber: '206', sync: { rooms: ['102'], received_at: 'garbage' }, now: NOW }).reason, 'stale');
});
test('decision: restaurant QR → allow even when on', () => {
  assert.deepEqual(decideOccupancy({ enabled: true, roomKind: 'restaurant', roomNumber: 'Kitchen · Table 1', sync: FRESH, now: NOW }), { allowed: true, reason: 'restaurant' });
});
test('normRoom', () => { assert.equal(normRoom(' 102 '), '102'); assert.equal(normRoom('A  1'), 'a 1'); assert.equal(normRoom(null), ''); });

// ── 2. routes against the in-memory database ───────────────────────────────
const ACTIVE = { subscription_status: 'active', plan_valid_to: iso(NOW + 30 * 86400000), trial_end_date: null };
const baseTables = (over = {}) => ({
  hotels: [
    { id: 'H1', hotel_name: 'Wenzet', ...ACTIVE, occupancy_check_enabled: true, kitchen_hours_enabled: false },
    { id: 'H2', hotel_name: 'Other', ...ACTIVE, occupancy_check_enabled: false, kitchen_hours_enabled: false },
  ],
  rooms: [
    { id: 'R102', hotel_id: 'H1', number: '102', qr_token: 'qr-102', is_active: true, kind: 'room' },
    { id: 'R206', hotel_id: 'H1', number: '206', qr_token: 'qr-206', is_active: true, kind: 'room' },
    { id: 'RT1', hotel_id: 'H1', number: 'Kitchen · Table 1', qr_token: 'qr-t1', is_active: true, kind: 'restaurant', outlet_name: 'Kitchen', table_no: '1' },
    { id: 'X206', hotel_id: 'H2', number: '206', qr_token: 'qr-x206', is_active: true, kind: 'room' },
  ],
  food_items: [
    { id: 'F1', hotel_id: 'H1', name: 'Fish Fingers', price: 350, is_available: true, category: 'Starters', sort_order: 1 },
    { id: 'F2', hotel_id: 'H2', name: 'Tea', price: 20, is_available: true, category: 'Drinks', sort_order: 1 },
  ],
  room_occupancy: [{ hotel_id: 'H1', rooms: ['102', '103'], received_at: iso(Date.now() - 60_000) }],
  service_options: [], food_orders: [], service_requests: [], food_order_status_events: [], service_request_status_events: [],
  ...over,
});

let base, server;
test.before(async () => {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/hotel', require('../routes/hotel'));
  app.use('/api/integration', require('../routes/integration'));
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
const order = (qr, extra = {}, headers = {}) => call('POST', `/api/hotel/guest/${qr}/order`, { items: [{ foodItem: qr === 'qr-x206' ? 'F2' : 'F1', quantity: 1 }], device: 'gDEVICE1234567890', ...extra }, headers);
const service = (qr) => call('POST', `/api/hotel/guest/${qr}/service`, { type: 'Room Cleaning', device: 'gDEVICE1234567890' });
const UA = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 10) Chrome/158', 'X-Forwarded-For': '49.36.10.20, 10.0.0.1' };

test('switch OFF hotel: GET has no `ordering` key; order + service accepted (empty room 206)', async () => {
  fake.reset(baseTables());
  const g = await call('GET', '/api/hotel/guest/qr-x206');
  assert.equal(g.status, 200);
  assert.equal('ordering' in g.json.data, false);
  const o = await order('qr-x206');
  assert.equal(o.status, 201);
  const s = await service('qr-x206');
  assert.equal(s.status, 201);
});

test('switch ON + fresh + occupied room 102: GET allowed, order 201, service 201', async () => {
  fake.reset(baseTables());
  const g = await call('GET', '/api/hotel/guest/qr-102');
  assert.deepEqual(g.json.data.ordering, { allowed: true, reason: 'occupied' });
  assert.equal((await order('qr-102')).status, 201);
  assert.equal((await service('qr-102')).status, 201);
});

test('switch ON + fresh + empty room 206: GET refused flag; order 403 ROOM_NOT_OCCUPIED; service 403; nothing stored, no push', async () => {
  fake.reset(baseTables()); pushes.length = 0;
  const g = await call('GET', '/api/hotel/guest/qr-206');
  assert.equal(g.json.data.ordering.allowed, false);
  assert.equal(g.json.data.ordering.code, 'ROOM_NOT_OCCUPIED');
  const o = await order('qr-206');
  assert.equal(o.status, 403);
  assert.deepEqual(o.json, { success: false, code: 'ROOM_NOT_OCCUPIED', message: 'Please contact reception to place an order.' });
  const s = await service('qr-206');
  assert.equal(s.status, 403);
  assert.equal(s.json.code, 'ROOM_NOT_OCCUPIED');
  assert.equal(fake.state.tables.food_orders.length, 0);
  assert.equal(fake.state.tables.service_requests.length, 0);
  assert.equal(pushes.length, 0);
});

test('switch ON + STALE data → 206 allowed', async () => {
  fake.reset(baseTables({ room_occupancy: [{ hotel_id: 'H1', rooms: ['102'], received_at: iso(Date.now() - 20 * 60_000) }] }));
  assert.equal((await order('qr-206')).status, 201);
  assert.equal((await call('GET', '/api/hotel/guest/qr-206')).json.data.ordering.allowed, true);
});

test('switch ON + EMPTY set → 206 allowed', async () => {
  fake.reset(baseTables({ room_occupancy: [{ hotel_id: 'H1', rooms: [], received_at: iso(Date.now()) }] }));
  assert.equal((await order('qr-206')).status, 201);
});

test('switch ON + no occupancy row / table missing → allowed', async () => {
  fake.reset(baseTables({ room_occupancy: [] }));
  assert.equal((await order('qr-206')).status, 201);
  fake.reset(baseTables(), { missingTables: ['room_occupancy'] });
  assert.equal((await order('qr-206')).status, 201);
});

test('switch ON: RESTAURANT table QR always allowed, GET has no ordering flag', async () => {
  fake.reset(baseTables());
  assert.equal((await order('qr-t1')).status, 201);
  const g = await call('GET', '/api/hotel/guest/qr-t1');
  assert.equal('ordering' in g.json.data, false);
});

test('migration NOT run (columns/tables absent): everything works as before', async () => {
  const t = baseTables();
  t.hotels.forEach(h => delete h.occupancy_check_enabled);
  fake.reset(t, {
    missingCols: { hotels: ['occupancy_check_enabled'], food_orders: ['requester_ip', 'requester_ua'], service_requests: ['requester_ip', 'requester_ua', 'guest_device'] },
    missingTables: ['room_occupancy', 'food_order_status_events', 'service_request_status_events'],
  });
  const o = await order('qr-206', {}, UA);
  assert.equal(o.status, 201);
  assert.equal(fake.state.tables.food_orders.length, 1);
  assert.equal(fake.state.tables.food_orders[0].requester_ip, undefined);
  assert.equal((await service('qr-206')).status, 201);
  assert.equal(fake.state.tables.service_requests.length, 1);
  // staff status change still works without the events table
  testUser = { id: 'U1', email: 'info@wenzet.com', role: 'hoteladmin', hotel: { id: 'H1', ...ACTIVE } };
  const p = await call('PATCH', `/api/hotel/food-orders/${fake.state.tables.food_orders[0].id}/status`, { status: 'preparing' });
  assert.equal(p.status, 200);
  assert.equal(p.json.data.status, 'preparing');
});

test('audit: order + request store IP (first XFF hop), UA, device; guest responses do not show them', async () => {
  fake.reset(baseTables());
  const o = await order('qr-102', {}, UA);
  assert.equal(o.status, 201);
  const row = fake.state.tables.food_orders[0];
  assert.equal(row.requester_ip, '49.36.10.20');
  assert.match(row.requester_ua, /Android 10/);
  assert.equal(row.guest_device, 'gDEVICE1234567890');
  assert.equal('requester_ip' in o.json.data, false);
  assert.equal(o.json.data.guest_device, null, 'room order: guest_device shape kept (null) for the guest');
  row.created_at = new Date().toISOString();   // the real table fills this by default
  const list = await call('GET', '/api/hotel/guest/qr-102/orders');
  assert.equal(list.json.data.orders[0].requester_ip, undefined);
  assert.equal(list.json.data.orders[0].guest_device, null);
  const s = await call('POST', '/api/hotel/guest/qr-102/service', { type: 'Room Cleaning', device: 'gDEVICE1234567890' }, UA);
  assert.equal(s.status, 201);
  assert.equal(fake.state.tables.service_requests[0].requester_ip, '49.36.10.20');
  assert.equal(fake.state.tables.service_requests[0].guest_device, 'gDEVICE1234567890');
  assert.equal('guest_device' in s.json.data, false);
  assert.equal('requester_ua' in s.json.data, false);
});

test('audit: staff PATCH (food + service) → status events with user, app/web, session, IP', async () => {
  fake.reset(baseTables());
  await order('qr-102'); await order('qr-102'); await service('qr-102');
  const [o1] = fake.state.tables.food_orders;
  const sr = fake.state.tables.service_requests[0];
  // a JWT-shaped bearer (only the payload is read for iat; auth itself is stubbed)
  const jwt = 'x.' + Buffer.from(JSON.stringify({ id: 'U1', iat: 1765380000 })).toString('base64url') + '.y';
  testUser = { id: 'U1', email: 'info@wenzet.com', role: 'hoteladmin', hotel: { id: 'H1', ...ACTIVE } };
  const appHdr = { Authorization: `Bearer ${jwt}`, Origin: 'https://localhost', 'User-Agent': 'StayXPulse-Android', 'X-Forwarded-For': '103.1.2.3' };
  assert.equal((await call('PATCH', `/api/hotel/food-orders/${o1.id}/status`, { status: 'preparing' }, appHdr)).status, 200);
  assert.equal((await call('PATCH', `/api/hotel/service-requests/${sr.id}/status`, { status: 'completed' }, { ...appHdr, Origin: 'https://stayxpulse.sunver.in' })).status, 200);
  const ev = fake.state.tables.food_order_status_events;
  assert.equal(ev.length, 1);
  assert.equal(ev[0].actor_type, 'staff');
  assert.equal(ev[0].from_status, null, 'fake rows have no status yet; real rows read "pending"');
  assert.equal(ev[0].to_status, 'preparing');
  assert.equal(ev[0].user_email, 'info@wenzet.com');
  assert.equal(ev[0].client, 'app');
  assert.equal(ev[0].session_iat, new Date(1765380000 * 1000).toISOString());
  assert.equal(ev[0].ip, '103.1.2.3');
  const sev = fake.state.tables.service_request_status_events;
  assert.equal(sev.length, 1);
  assert.equal(sev[0].client, 'web');
  assert.equal(sev[0].to_status, 'completed');
});

test('audit with uuid ids: integration status + guest cancel write events; from_status recorded', async () => {
  const U1 = '11111111-1111-4111-8111-111111111111', U2 = '22222222-2222-4222-8222-222222222222';
  fake.reset(baseTables({ food_orders: [
    { id: U1, hotel_id: 'H1', room_id: 'R102', room_number: '102', items: [], total_amount: 350, status: 'pending', guest_note: '', created_at: iso(Date.now() - 60_000) },
    { id: U2, hotel_id: 'H1', room_id: 'R102', room_number: '102', items: [], total_amount: 350, status: 'pending', guest_note: '', created_at: iso(Date.now() - 60_000) },
  ] }));
  const st = await call('POST', `/api/integration/food-orders/${U1}/status`, { status: 'preparing' }, { Authorization: 'Bearer live-key-WZ01' });
  assert.equal(st.status, 200);
  assert.equal(st.json.changed, true);
  const c = await call('POST', `/api/hotel/guest/qr-102/orders/${U2}/cancel`, { device: 'gDEVICE1234567890' }, UA);
  assert.equal(c.status, 200);
  const ev = fake.state.tables.food_order_status_events;
  assert.equal(ev.length, 2);
  const integ = ev.find(e => e.actor_type === 'integration');
  assert.equal(integ.from_status, 'pending');
  assert.equal(integ.to_status, 'preparing');
  assert.match(integ.integration_token_label, /live key …WZ01 \(key-live\)/);
  const guest = ev.find(e => e.actor_type === 'guest');
  assert.equal(guest.to_status, 'cancelled');
  assert.equal(guest.guest_device, 'gDEVICE1234567890');
  assert.equal(guest.ip, '49.36.10.20');
});

test('integration POST /occupancy: live key stores set; test key refused; other hotel isolated; bad body 400', async () => {
  fake.reset(baseTables({ room_occupancy: [] }));
  const live = { Authorization: 'Bearer live-key-WZ01' };
  assert.equal((await call('POST', '/api/integration/occupancy', { rooms: ['102'] }, { Authorization: 'Bearer test-key-WZ02' })).status, 403);
  assert.equal((await call('POST', '/api/integration/occupancy', { rooms: ['102'] }, { Authorization: 'Bearer nope-nope-nope-nope' })).status, 401);
  assert.equal((await call('POST', '/api/integration/occupancy', { rooms: 'x' }, live)).status, 400);
  const r = await call('POST', '/api/integration/occupancy', { rooms: [' 102', '103', '102', '', 'ZZ9'], generated_at: iso(Date.now()) }, live);
  assert.equal(r.status, 200);
  assert.equal(r.json.rooms, 3);
  assert.deepEqual(r.json.unknown, ['103', 'ZZ9']);
  const row = fake.state.tables.room_occupancy.find(x => x.hotel_id === 'H1');
  assert.deepEqual(row.rooms, ['102', '103', 'ZZ9']);
  assert.equal(fake.state.tables.room_occupancy.length, 1);
  // second push replaces the set (upsert per hotel)
  await call('POST', '/api/integration/occupancy', { rooms: ['206'] }, live);
  assert.equal(fake.state.tables.room_occupancy.length, 1);
  assert.deepEqual(fake.state.tables.room_occupancy[0].rooms, ['206']);
  // now 206 is occupied and 102 is not
  assert.equal((await order('qr-206')).status, 201);
  assert.equal((await order('qr-102')).status, 403);
  // a push from another hotel's key never touches H1
  await call('POST', '/api/integration/occupancy', { rooms: ['1'] }, { Authorization: 'Bearer live-key-OTH1' });
  assert.deepEqual(fake.state.tables.room_occupancy.find(x => x.hotel_id === 'H1').rooms, ['206']);
  // table missing → 503, nothing else breaks
  fake.reset(baseTables(), { missingTables: ['room_occupancy'] });
  assert.equal((await call('POST', '/api/integration/occupancy', { rooms: ['102'] }, live)).status, 503);
});
