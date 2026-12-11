// Minimal in-memory stand-in for the supabase-js query builder, just enough
// for the founding-offer tests. No network, no real database.
//
//   const fake = require('./helpers/fakeSupabase');
//   fake.reset({ hotels: [...], plans: [...] }, { missingCols: { hotels: ['setup_status'] } });
//   require.cache[require.resolve('../utils/supabase')] = { exports: fake.client, ... }
//
// fake.calls records every from(table) so tests can assert "no DB call".

let state = { tables: {}, missingCols: {}, unique: { payments: ['payment_id'] }, calls: [] };
let idSeq = 1;

const reset = (tables = {}, opts = {}) => {
  state = {
    tables: JSON.parse(JSON.stringify(tables)),
    missingCols: opts.missingCols || {},
    missingTables: opts.missingTables || [],
    unique: { payments: ['payment_id'], ...(opts.unique || {}) },
    calls: [],
  };
  idSeq = 1;
};

const missingErr = (col) => ({ code: '42703', message: `column "${col}" does not exist` });

class Query {
  constructor(table) {
    this.table = table; this.op = 'select'; this.filters = []; this.cols = '*';
    this.countMode = null; this.head = false; this.payload = null; this.returning = false;
    this.mode = 'many'; this.limitN = null;
  }
  rows() { return (state.tables[this.table] = state.tables[this.table] || []); }
  checkCols(names) {
    const miss = state.missingCols[this.table] || [];
    for (const n of names) if (miss.includes(n)) return missingErr(n);
    return null;
  }
  select(cols = '*', opts = {}) {
    if (this.op === 'select') { this.cols = cols; this.countMode = opts.count || null; this.head = !!opts.head; }
    else this.returning = true;
    return this;
  }
  insert(obj) { this.op = 'insert'; this.payload = obj; return this; }
  update(obj) { this.op = 'update'; this.payload = obj; return this; }
  eq(c, v)  { this.filters.push(r => r[c] === v); this.fcols = [...(this.fcols || []), c]; return this; }
  neq(c, v) { this.filters.push(r => r[c] !== v); this.fcols = [...(this.fcols || []), c]; return this; }
  is(c, v)  { this.filters.push(r => (v === null ? r[c] == null : r[c] === v)); this.fcols = [...(this.fcols || []), c]; return this; }
  not(c, op, v) { if (op === 'is' && v === null) this.filters.push(r => r[c] != null); else this.filters.push(r => r[c] !== v); this.fcols = [...(this.fcols || []), c]; return this; }
  in(c, vs) { this.filters.push(r => vs.includes(r[c])); return this; }
  gte(c, v) { this.filters.push(r => r[c] != null && r[c] >= v); return this; }
  lte(c, v) { this.filters.push(r => r[c] != null && r[c] <= v); return this; }
  gt(c, v)  { this.filters.push(r => r[c] != null && r[c] > v); return this; }
  lt(c, v)  { this.filters.push(r => r[c] != null && r[c] < v); return this; }
  upsert(obj, opts = {}) { this.op = 'upsert'; this.payload = obj; this.conflict = (opts.onConflict || 'id').split(',').map(x => x.trim()); return this; }
  or(expr) {
    // supports "col.is.null,col.lte.<iso>"
    const parts = expr.split(',').map(p => { const [c, op, ...rest] = p.split('.'); return { c, op, v: rest.join('.') }; });
    this.filters.push(r => parts.some(({ c, op, v }) => (op === 'is' && v === 'null' ? r[c] == null : op === 'lte' ? (r[c] != null && r[c] <= v) : false)));
    return this;
  }
  order(col, opts = {}) { this.orderBy = { col, asc: opts.ascending !== false }; return this; }
  range() { return this; }
  limit(n) { this.limitN = n; return this; }
  single() { this.mode = 'single'; return this; }
  maybeSingle() { this.mode = 'maybe'; return this; }

  embed(row) {
    const out = { ...row };
    if (/hotels\(/.test(this.cols)) out.hotels = (state.tables.hotels || []).find(h => h.id === row.hotel_id) || null;
    if (/plans\(/.test(this.cols))  out.plans  = (state.tables.plans  || []).find(p => p.id === row.plan_id)  || null;
    return out;
  }
  wanted() {
    if (!this.cols || this.cols === '*') return [];
    return this.cols.split(',').map(s => s.trim()).filter(s => s && !s.includes('(') && s !== '*');
  }

  exec() {
    const colErr = this.checkCols([...(this.fcols || []), ...(this.op === 'select' ? this.wanted() : []), ...(this.payload && !Array.isArray(this.payload) ? Object.keys(this.payload) : [])]);
    if (colErr) return { data: null, error: colErr, count: null };
    if (state.missingTables && state.missingTables.includes(this.table)) return { data: null, error: { code: '42P01', message: `relation "${this.table}" does not exist` }, count: null };
    const rows = this.rows();
    if (this.op === 'upsert') {
      const items = Array.isArray(this.payload) ? this.payload : [this.payload];
      const made = [];
      for (const it of items) {
        const hit = rows.find(r => this.conflict.every(c => r[c] === it[c]));
        if (hit) { Object.assign(hit, it); made.push(hit); } else { const row = { id: `id-${idSeq++}`, ...it }; rows.push(row); made.push(row); }
      }
      return this.returning ? this.shape(made) : { data: null, error: null };
    }
    if (this.op === 'insert') {
      const items = Array.isArray(this.payload) ? this.payload : [this.payload];
      const made = [];
      for (const it of items) {
        for (const u of (state.unique[this.table] || [])) {
          if (it[u] != null && rows.some(r => r[u] === it[u])) return { data: null, error: { code: '23505', message: `duplicate key value violates unique constraint "${this.table}_${u}_key"` } };
        }
        const row = { id: `id-${idSeq++}`, ...it };
        if (this.table === 'payments' && !row.invoice_number) row.invoice_number = `SXP-T${idSeq}`;
        rows.push(row); made.push(row);
      }
      return this.shape(made);
    }
    let hit = rows.filter(r => this.filters.every(f => f(r)));
    if (this.op === 'update') {
      hit.forEach(r => Object.assign(r, this.payload));
      return this.returning ? this.shape(hit) : { data: null, error: null };
    }
    if (this.countMode) return { data: this.head ? null : hit, error: null, count: hit.length };
    if (this.orderBy) {
      const { col, asc } = this.orderBy;
      hit = [...hit].sort((a, b) => (a[col] === b[col] ? 0 : (a[col] < b[col] ? -1 : 1)) * (asc ? 1 : -1));
    }
    if (this.limitN != null) hit = hit.slice(0, this.limitN);
    return this.shape(hit.map(r => this.embed(r)));
  }
  shape(list) {
    if (this.mode === 'single') return list.length === 1 ? { data: list[0], error: null } : { data: null, error: { code: 'PGRST116', message: 'not exactly one row' } };
    if (this.mode === 'maybe')  return { data: list[0] || null, error: null };
    return { data: list, error: null };
  }
  then(res, rej) { try { res(this.exec()); } catch (e) { rej(e); } }
}

const client = {
  from(table) { state.calls.push(table); return new Query(table); },
};

module.exports = { client, reset, get state() { return state; } };
