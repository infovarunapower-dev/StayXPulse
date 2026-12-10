// ─────────────────────────────────────────────────────────────────────────────
//  Audit trail (2026-12-10, after the room 206 investigation): who placed an
//  order / request and who moved its status. Store only — nothing is shown to
//  guests. Every write here is BEST EFFORT: an audit problem (table or column
//  not created yet, database hiccup) never fails or changes the main action.
// ─────────────────────────────────────────────────────────────────────────────
const supabase = require('./supabase');

const clip = (v, n) => { if (v == null) return null; const s = String(v).trim(); return s ? s.slice(0, n) : null; };
const firstHop = (v) => clip(String(v || '').split(',')[0], 100);

// Requester IP: x-forwarded-for first hop, then x-real-ip, then x-vercel-forwarded-for, then the socket.
function requesterIp(req) {
  const h = (req && req.headers) || {};
  return firstHop(h['x-forwarded-for']) || firstHop(h['x-real-ip']) || firstHop(h['x-vercel-forwarded-for'])
    || clip(req && (req.ip || (req.socket && req.socket.remoteAddress)), 100);
}
const userAgent = (req) => clip(req && req.headers && req.headers['user-agent'], 400);

// Staff client: the Android app (Capacitor) calls the API from origin
// https://localhost or capacitor://localhost; the web dashboard from the site.
function clientKind(req) {
  const o = String((req && req.headers && (req.headers.origin || req.headers.referer)) || '').toLowerCase();
  if (/^(capacitor|ionic):\/\/localhost|^https?:\/\/localhost(?::\d+)?(\/|$)/.test(o)) return 'app';
  if (o) return 'web';
  return null;
}

// JWT "issued at" of the staff login: one value per sign-in, so two phones on
// the same shared login usually show different values. Not a secret.
function sessionIat(req) {
  try {
    const h = (req && req.headers && req.headers.authorization) || '';
    const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
    const part = tok.split('.')[1];
    if (!part) return null;
    const p = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return Number.isFinite(p.iat) ? new Date(p.iat * 1000).toISOString() : null;
  } catch (_) { return null; }
}

// Extra columns for a guest order / request insert.
const requesterFields = (req) => ({ requester_ip: requesterIp(req), requester_ua: userAgent(req) });

// A column/table the migration has not created yet (PostgREST / Postgres codes).
const isSchemaMissing = (e) => !!e && (['42703', '42P01', 'PGRST204', 'PGRST205'].includes(e.code)
  || /column|schema cache|does not exist|relation/i.test(e.message || ''));

/**
 * Insert `row` (with the audit columns) into `table`; when the audit columns are
 * not there yet, insert the plain row instead. Returns the supabase result of
 * the insert that ran, i.e. exactly what the caller got before.
 */
async function insertWithAudit(table, row, audit) {
  const first = await supabase.from(table).insert({ ...row, ...audit }).select().single();
  if (first.error && isSchemaMissing(first.error)) return supabase.from(table).insert(row).select().single();
  return first;
}

/**
 * One status-change row. kind 'food' → food_order_status_events (order_id),
 * kind 'service' → service_request_status_events (request_id). Never throws.
 *   actor: { type: 'staff'|'integration'|'guest'|'system', user?, integration?, device? }
 */
async function logStatusEvent(req, kind, { id, hotelId, from, to, actor }) {
  try {
    const a = actor || {};
    const u = a.user || null;
    const row = {
      hotel_id: hotelId || null,
      from_status: from == null ? null : String(from),
      to_status: to == null ? null : String(to),
      actor_type: a.type || 'system',
      user_id: u ? u.id || null : null,
      user_email: u ? clip(u.email, 200) : null,
      user_role: u ? clip(u.role, 50) : null,
      integration_token_label: a.integration ? clip(a.integration, 200) : null,
      client: a.type === 'staff' ? clientKind(req) : null,
      session_iat: a.type === 'staff' ? sessionIat(req) : null,
      guest_device: a.device || null,
      ip: requesterIp(req),
      user_agent: userAgent(req),
    };
    if (kind === 'service') row.request_id = id; else row.order_id = id;
    const table = kind === 'service' ? 'service_request_status_events' : 'food_order_status_events';
    const { error } = await supabase.from(table).insert(row);
    if (error && !isSchemaMissing(error)) console.warn(`[audit] ${table}: ${error.message}`);
  } catch (e) {
    try { console.warn(`[audit] status event not stored: ${e.message}`); } catch (_) { /* ignore */ }
  }
}

module.exports = { requesterIp, userAgent, clientKind, sessionIat, requesterFields, insertWithAudit, logStatusEvent, isSchemaMissing };
