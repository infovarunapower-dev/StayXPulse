// ─────────────────────────────────────────────────────────────────────────────
//  HMX integration keys (table integration_tokens).
//
//  A key looks like  sxp_live_<32 chars>  or  sxp_test_<32 chars>, so the key
//  itself tells HMX which feed it opens. Only its sha256 is stored (027); the
//  plain key is shown to the hotel once, when it is made. The two hand-made
//  Wenzet keys (pos_live_… / pos_test_…) keep working through their hash.
// ─────────────────────────────────────────────────────────────────────────────
const crypto   = require('crypto');
const supabase = require('./supabase');

const hashKey = (k) => crypto.createHash('sha256').update(String(k), 'utf8').digest('hex');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
function newKey(mode = 'live') {
  const bytes = crypto.randomBytes(32);
  let s = '';
  for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
  return `sxp_${mode === 'test' ? 'test' : 'live'}_${s}`;
}

// Column missing (027 not run yet): PostgREST 42703 / PGRST204.
const missingColumn = (e) => !!e && (e.code === '42703' || e.code === 'PGRST204' || /token_hash|last_used_at|token_last4|revoked_at/.test(e.message || ''));

// Key → { id, hotelId, mode, lastUsedAt } or null. Hash first; the plain-text
// column is a fallback until 028 clears it (or while 027 is not applied).
async function findKey(key) {
  if (!key || key.length < 16 || key.length > 128) return null;
  const { data, error } = await supabase.from('integration_tokens')
    .select('id, hotel_id, mode, is_active, last_used_at').eq('token_hash', hashKey(key)).maybeSingle();
  let row = data;
  if (!row && (error ? missingColumn(error) : true)) {
    const r = await supabase.from('integration_tokens').select('id, hotel_id, mode, is_active').eq('token', key).maybeSingle();
    row = r.data;
  }
  if (!row || !row.is_active || !row.hotel_id) return null;
  return { id: row.id, hotelId: row.hotel_id, mode: row.mode === 'test' ? 'test' : 'live', lastUsedAt: row.last_used_at || null };
}

// "Last used" for the status line — written at most once a minute per key.
async function touchKey(k) {
  if (k.lastUsedAt && Date.now() - new Date(k.lastUsedAt).getTime() < 60_000) return;
  try { await supabase.from('integration_tokens').update({ last_used_at: new Date().toISOString() }).eq('id', k.id); } catch (_) { /* best effort */ }
}

module.exports = { hashKey, newKey, findKey, touchKey, missingColumn };
