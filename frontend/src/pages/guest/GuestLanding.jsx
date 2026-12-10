import React, { useState, useEffect } from 'react';
import { useParams } from 'react-router-dom';
import axios from 'axios';
import { API_BASE } from '../../config';
import { LANGUAGES, LANG_KEY, getDict, translateRoomType } from './translations';
import './GuestLanding.css';

const BASE = API_BASE;

const SERVICE_OPTIONS = [
  { icon:'🛁', label:'Extra Towels / Toiletries' },
  { icon:'🧹', label:'Room Cleaning'             },
  { icon:'❄️', label:'AC / Heating Issue'        },
  { icon:'🛏', label:'Extra Pillow / Blanket'    },
  { icon:'💡', label:'Electrical Issue'           },
  { icon:'📞', label:'Wake-up Call'              },
  { icon:'🔒', label:'Room Key Issue'            },
  { icon:'🚿', label:'Hot Water Issue'           },
  { icon:'🍽', label:'Dining Table Setup'        },
  { icon:'🧺', label:'Laundry Service'           },
  { icon:'🔇', label:'Noise Complaint'           },
  { icon:'📡', label:'TV / WiFi Issue'           },
  { icon:'🚕', label:'Cab Request'               },
];

// Guest page is light-only (public), so status colors are fixed light tints.
const STATUS_META = {
  pending:       { color: '#B45309', bg: '#FEF3C7' },
  preparing:     { color: '#1D4ED8', bg: '#DBEAFE' },
  delivered:     { color: '#047857', bg: '#D1FAE5' },
  cancelled:     { color: '#B91C1C', bg: '#FEE2E2' },
  'in-progress': { color: '#1D4ED8', bg: '#DBEAFE' },
  completed:     { color: '#047857', bg: '#D1FAE5' },
};

const StatusPill = ({ status, t }) => {
  const m = STATUS_META[status] || { color: '#374151', bg: '#F3F4F6' };
  return (
    <span style={{ fontSize: 12, fontWeight: 700, color: m.color, background: m.bg, textTransform: 'capitalize', padding: '3px 11px', borderRadius: 20 }}>
      {t.status[status] || status}
    </span>
  );
};

// Visual tracker for food orders: Placed → Preparing → Delivered
const ORDER_STEPS = ['Placed', 'Preparing', 'Delivered'];
const STEP_INDEX  = { pending: 0, preparing: 1, delivered: 2 };
const OrderTracker = ({ status, t }) => {
  if (status === 'cancelled') return <div className="gl-track-cancelled">{t.cancelledNote}</div>;
  const ai = STEP_INDEX[status] ?? 0;
  return (
    <div className="gl-track">
      {ORDER_STEPS.map((label, i) => (
        <div key={label} className={`gl-track-step ${i < ai ? 'done' : ''} ${i === ai ? 'active' : ''}`}>
          {i > 0 && <div className="gl-track-line" />}
          <div className="gl-track-dot">{i < ai ? '✓' : i + 1}</div>
          <div className="gl-track-label">{t.steps[label]}</div>
        </div>
      ))}
    </div>
  );
};

// Restaurant QR: one QR on every table, so this phone gets its own random id
// (kept in the browser) and sees / cancels only the orders it placed.
const DEVICE_KEY = 'sxp_guest_device';
const guestDeviceId = () => {
  try {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id || !/^[A-Za-z0-9_-]{12,64}$/.test(id)) {
      const a = new Uint8Array(16);
      (window.crypto || window.msCrypto).getRandomValues(a);
      id = 'g' + Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch { return null; }
};

const GuestLanding = () => {
  const { qrToken }      = useParams();
  const [page,   setPage] = useState(null); // null=loading, 'error', 'app'
  const [hotel,  setHotel]= useState(null);
  const [room,   setRoom] = useState(null);
  const [menu,   setMenu] = useState({});
  const [tab,    setTab]  = useState('service');
  const [cart,   setCart] = useState([]);      // [{foodItem,name,price,quantity}]
  const [orders, setOrders]= useState({ orders:[], requests:[] });
  const [placing,setPlace] = useState(false);
  const [success,setSuccess]=useState('');
  const [guestNote,setNote]=useState('');
  const device = React.useMemo(guestDeviceId, []);
  const [showCart,setShowCart]=useState(false);
  const [menuCat,   setMenuCat]   = useState('all');  // category chip filter
  const [menuSearch,setMenuSearch]= useState('');
  const [vegFilter, setVegFilter] = useState('all');  // all | veg | nonveg
  const [lang, setLang] = useState(() => localStorage.getItem(LANG_KEY) || 'en');
  const [menuLoading, setMenuLoading] = useState(false);
  const [services, setServices] = useState(SERVICE_OPTIONS); // hotel's own list; falls back to defaults
  const [kitchen, setKitchen] = useState({ enabled:false, isOpen:true, slots:[], open:'', close:'' });
  const [active, setActive] = useState(true);   // hotel subscription live? false ⇒ ordering paused
  // Occupancy check (only sent when the hotel switched it on): allowed:false ⇒
  // this room is not checked in, so ordering/requests go through reception.
  const [ordering, setOrdering] = useState(null);

  const [wakeOpen, setWakeOpen] = useState(false);
  const [wakeTime, setWakeTime] = useState('07:00');

  // Cab Request: a two-step flow (choose type → details → time).
  const [cabOpen, setCabOpen] = useState(false);
  const [cabStep, setCabStep] = useState('choose'); // choose | pickup | sightseeing
  const [cabFrom, setCabFrom] = useState('');
  const [cabTo,   setCabTo]   = useState('');
  const [cabText, setCabText] = useState('');
  const [cabTime, setCabTime] = useState('');

  const t = getDict(lang);
  const langRef = React.useRef(lang);
  const changeLang = (code) => {
    setLang(code);
    langRef.current = code;
    localStorage.setItem(LANG_KEY, code);
    // The category chip holds a translated string; after a language switch the
    // menu keys change and the old selection matches nothing. Reset to All.
    setMenuCat('all');
  };

  // Re-fetch the menu whenever the language changes — the backend returns item
  // names/descriptions/categories translated to the requested language (Russian
  // is AI-translated once and cached server-side). RU can take several seconds
  // while EN returns fast, so guard against an out-of-order response applying
  // the wrong language's menu.
  useEffect(() => {
    const reqLang = lang;
    setMenuLoading(true);
    axios.get(`${BASE}/hotel/guest/${qrToken}`, { params: { lang } })
      .then(r => {
        if (reqLang !== langRef.current) return;   // a newer switch superseded this
        setHotel(r.data.data.hotel); setRoom(r.data.data.room); setMenu(r.data.data.menu);
        // Restaurant QR opens straight on the menu (no room services there)
        if (r.data.data.room?.kind === 'restaurant') setTab(tb => (tb === 'service' ? 'menu' : tb));
        setPage('app');
        setActive(r.data.data.active !== false);
        setOrdering(r.data.data.ordering || null);

        if (Array.isArray(r.data.data.serviceOptions) && r.data.data.serviceOptions.length) setServices(r.data.data.serviceOptions);
        if (r.data.data.kitchen) setKitchen(r.data.data.kitchen);
      })
      .catch(() => setPage(p => p === 'app' ? 'app' : 'error'))
      .finally(() => { if (reqLang === langRef.current) setMenuLoading(false); });
  }, [qrToken, lang]);

  // While the room is shown as "contact reception", look again every 2 minutes
  // and when the page comes back to the front (the desk may have just checked
  // the guest in). Only runs for a blocked room.
  const roomBlocked = !!(ordering && ordering.allowed === false && room?.kind !== 'restaurant');
  useEffect(() => {
    if (!roomBlocked) return undefined;
    const recheck = () => {
      if (document.visibilityState === 'hidden') return;
      axios.get(`${BASE}/hotel/guest/${qrToken}`, { params: { lang: langRef.current } })
        .then(r => setOrdering(r.data.data.ordering || null))
        .catch(() => {});
    };
    const id = setInterval(recheck, 120000);
    document.addEventListener('visibilitychange', recheck);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', recheck); };
  }, [roomBlocked, qrToken]);

  // Guest cancel: allowed only while the order is still "pending" (the server checks
  // again and refuses once the kitchen has it). cancelAsk = order id awaiting "Yes".
  const [cancelAsk, setCancelAsk]   = useState(null);
  const [cancelBusy, setCancelBusy] = useState(null);
  const [cancelMsg, setCancelMsg]   = useState({}); // order id → { ok, text }
  const cancelOrder = async (id) => {
    setCancelBusy(id);
    try {
      await axios.post(`${BASE}/hotel/guest/${qrToken}/orders/${id}/cancel`, { device });
      setCancelMsg(m => ({ ...m, [id]: { ok: true, text: t.cancelDone } }));
    } catch (err) {
      const d = err.response?.data || {};
      const text = d.code === 'CANNOT_CANCEL' && d.status === 'preparing' ? t.cannotCancel : (d.message || t.cannotCancel);
      setCancelMsg(m => ({ ...m, [id]: { ok: false, text } }));
    } finally {
      setCancelBusy(null); setCancelAsk(null); loadOrders();
    }
  };

  const loadOrders = () => {
    axios.get(`${BASE}/hotel/guest/${qrToken}/orders`, { params: { device } })
      .then(r => setOrders(r.data.data))
      .catch(() => {});
  };

  // Live order tracking: refresh immediately on open, then poll every 20s
  useEffect(() => {
    if (tab !== 'orders') return;
    loadOrders();
    const id = setInterval(loadOrders, 20000);
    return () => clearInterval(id);
  }, [tab]);

  // Cart helpers
  const kitchenClosed = (kitchen.enabled && !kitchen.isOpen) || roomBlocked;
  const fmt12g = (hhmm) => {
    if (!hhmm) return '';
    const [h, m] = hhmm.split(':').map(Number);
    return `${((h + 11) % 12) + 1}:${String(m).padStart(2,'0')} ${h < 12 ? 'AM' : 'PM'}`;
  };
  const addToCart = (item) => {
    if (kitchenClosed) return;
    setCart(prev => {
      const ex = prev.find(c => c.foodItem === item.id);
      if (ex) return prev.map(c => c.foodItem===item.id ? {...c,quantity:c.quantity+1} : c);
      return [...prev, { foodItem:item.id, name:item.name, price:item.price, quantity:1 }];
    });
  };
  const removeFromCart = (id) => setCart(prev => prev.filter(c=>c.foodItem!==id));
  const changeQty = (id, delta) => {
    setCart(prev => prev.map(c => c.foodItem===id ? {...c,quantity:Math.max(1,c.quantity+delta)} : c));
  };
  const cartTotal  = cart.reduce((s,c) => s + c.price*c.quantity, 0);
  const cartCount  = cart.reduce((s,c) => s + c.quantity, 0);
  const getQty     = (id) => cart.find(c=>c.foodItem===id)?.quantity || 0;

  const placeOrder = async () => {
    if (cart.length===0) return;
    const resto = room?.kind === 'restaurant';
    setPlace(true);
    try {
      // device: this phone's random id (restaurant: My Orders / Cancel; room: stored for the hotel's records only)
      await axios.post(`${BASE}/hotel/guest/${qrToken}/order`, { items:cart, guestNote, device });
      setCart([]); setNote(''); setShowCart(false);
      setSuccess(t.orderPlaced);
      setTimeout(()=>setSuccess(''), 5000);
      setTab('orders'); loadOrders();
    } catch(err) {
      const d = err.response?.data || {};
      if (d.code === 'ROOM_NOT_OCCUPIED') setOrdering({ allowed:false, reason:'not_occupied' });
      const msg = d.code === 'ROOM_NOT_OCCUPIED' ? t.roomNotOccupied : (d.message || err.message || t.orderFailed);
      console.error('Order error:', msg, err);
      setSuccess(`❌ ${msg}`);
      setTimeout(()=>setSuccess(''), 4000);
    }
    finally { setPlace(false); }
  };

  const placeService = async (type, opts = {}) => {
    try {
      // `type` (and the note for scheduled requests) stays English — the hotel
      // admin dashboard reads it.
      await axios.post(`${BASE}/hotel/guest/${qrToken}/service`, {
        type, note: opts.note, scheduledFor: opts.scheduledFor, device,
      });
      setSuccess(t.requestSent(t.services[type] || type));
      setTimeout(()=>setSuccess(''),5000);
    } catch(err) {
      const d = err.response?.data || {};
      if (d.code === 'ROOM_NOT_OCCUPIED') setOrdering({ allowed:false, reason:'not_occupied' });
      const msg = d.code === 'ROOM_NOT_OCCUPIED' ? t.roomNotOccupiedService : (d.message || err.message || t.requestFailed);
      console.error('Service request error:', msg, err);
      setSuccess(`❌ ${msg}`);
      setTimeout(()=>setSuccess(''),4000);
    }
  };

  // Turn an "HH:MM" clock time into the next upcoming occurrence (rolls to
  // tomorrow if it has already passed today), so 6:30 always means the next 6:30.
  const timeToNext = (timeStr) => {
    const [hh, mm] = timeStr.split(':').map(Number);
    const target = new Date();
    target.setHours(hh, mm, 0, 0);
    const tomorrow = target.getTime() <= Date.now();
    if (tomorrow) target.setDate(target.getDate() + 1);
    const friendly = target.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
    return { iso: target.toISOString(), friendly, tomorrow };
  };

  // Notes are kept in English for the admin dashboard.
  const submitWake = () => {
    if (!wakeTime) return;
    const { iso, friendly, tomorrow } = timeToNext(wakeTime);
    setWakeOpen(false);
    placeService('Wake-up Call', {
      note: `Wake-up at ${friendly}${tomorrow ? ' (tomorrow)' : ''}`,
      scheduledFor: iso,
    });
  };

  const openCab = () => {
    setCabStep('choose'); setCabFrom(''); setCabTo(''); setCabText(''); setCabTime('');
    setCabOpen(true);
  };
  const submitCab = () => {
    if (!cabTime) return;
    let note;
    if (cabStep === 'pickup') {
      if (!cabFrom.trim() || !cabTo.trim()) return;
      note = `Cab · Pickup & Drop — From: ${cabFrom.trim()} → To: ${cabTo.trim()}`;
    } else {
      if (!cabText.trim()) return;
      note = `Cab · Sightseeing — ${cabText.trim()}`;
    }
    const { iso } = timeToNext(cabTime);
    setCabOpen(false);
    placeService('Cab Request', { note, scheduledFor: iso });
  };

  if (!page) return <div className="gl-loading"><div className="gl-spinner"/><div>{t.loading}</div></div>;
  if (page==='error') return (
    <div className="gl-error">
      <div style={{fontSize:56,marginBottom:16}}>🔗</div>
      <div style={{fontSize:20,fontWeight:700,marginBottom:8}}>{t.invalidTitle}</div>
      <div style={{fontSize:14,color:'#9CA3AF'}}>{t.invalidBody}</div>
    </div>
  );

  // Hotel's subscription has lapsed → ordering and requests are paused. The
  // server also refuses the order/request POSTs, so this is a friendly screen
  // rather than the only guard.
  if (page==='app' && !active) return (
    <div className="gl-error">
      <div style={{fontSize:56,marginBottom:16}}>⏸️</div>
      <div style={{fontSize:20,fontWeight:700,marginBottom:8}}>{t.unavailableTitle || 'Service temporarily unavailable'}</div>
      <div style={{fontSize:14,color:'#9CA3AF',maxWidth:320,lineHeight:1.5}}>
        {t.unavailableBody || 'Online ordering and room-service requests are paused right now. Please contact the front desk for anything you need.'}
      </div>
    </div>
  );

  const fmtCur = n => `₹${Number(n||0).toLocaleString('en-IN')}`;
  const fmtTime = d => d ? new Date(d).toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit'}) : '';
  // Date-aware label so a guest can tell today's items apart at a glance — the
  // list clears at 12 noon daily, so anything shown is from the current window.
  const fmtWhen = d => {
    if (!d) return '';
    const dt = new Date(d), now = new Date();
    const same = (a,b) => a.toDateString() === b.toDateString();
    const yst = new Date(now); yst.setDate(now.getDate() - 1);
    const time = dt.toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit'});
    if (same(dt, now)) return `${t.today || 'Today'} · ${time}`;
    if (same(dt, yst)) return `${t.yesterday || 'Yesterday'} · ${time}`;
    return `${dt.toLocaleDateString('en-IN',{day:'2-digit',month:'short'})} · ${time}`;
  };

  return (
    <div className="gl-shell">
      {/* Header */}
      <div className="gl-header">
        {/* Language switcher — top-left corner */}
        <div className="gl-lang-bar">
          <div className="gl-lang-seg" role="group" aria-label={t.language}>
            <span className="gl-lang-globe" aria-hidden="true">🌐</span>
            {LANGUAGES.map(l => (
              <button key={l.code}
                className={`gl-lang-btn ${lang===l.code?'active':''}`}
                onClick={()=>changeLang(l.code)}
                aria-pressed={lang===l.code}
                title={l.label}>
                {l.flag} {l.short}
              </button>
            ))}
          </div>
        </div>

        <div className="gl-header-inner">
          {hotel.logoUrl && /^https?:\/\//.test(hotel.logoUrl)
            ? <img src={hotel.logoUrl} alt="logo" className="gl-logo"/>
            : <div className="gl-logo-placeholder">🏨</div>}
          <div style={{ minWidth: 0 }}>
            {room.kind === 'restaurant' ? (<>
              <div className="gl-hotel-name">{room.outletName || hotel.hotelName}</div>
              <div className="gl-room-info">🍴 {t.tableShort} {room.tableNo} &nbsp;·&nbsp; {room.outletName ? hotel.hotelName : t.restoMenu}</div>
            </>) : (<>
              <div className="gl-hotel-name">{hotel.hotelName}</div>
              <div className="gl-room-info">{t.room} {room.number} &nbsp;·&nbsp; {translateRoomType(room.type, lang)}</div>
            </>)}
            <div className="gl-hotel-phone">📞 {hotel.phone}</div>
          </div>

          {room.wifiSsid && (
            <div style={{
              marginLeft: 'auto', flexShrink: 0, alignSelf: 'flex-start',
              background: 'rgba(255,255,255,0.15)', border: '1px solid rgba(255,255,255,0.25)',
              borderRadius: 12, padding: '10px 14px', color: '#fff', maxWidth: 190,
            }}>
              <div style={{ fontSize: 12, fontWeight: 700, opacity: 0.9, marginBottom: 5, letterSpacing: '0.02em' }}>📶 WiFi</div>
              <div style={{ fontSize: 13, wordBreak: 'break-all', lineHeight: 1.3 }}>
                <span style={{ opacity: 0.8 }}>ID: </span><b>{room.wifiSsid}</b>
              </div>
              {room.wifiPassword && (
                <div style={{ fontSize: 13, marginTop: 3, wordBreak: 'break-all', lineHeight: 1.3 }}>
                  <span style={{ opacity: 0.8 }}>Password: </span><b>{room.wifiPassword}</b>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Success toast */}
      {success && <div className="gl-toast">{success}</div>}

      {/* Tabs */}
      <div className="gl-tabs">
        {[
          { id:'service', icon:'🛎', label:t.tabService },
          { id:'menu',    icon:'🍽', label:t.tabMenu    },
          { id:'orders',  icon:'📋', label:t.tabOrders  },
        ].filter(x => !(room.kind === 'restaurant' && x.id === 'service')).map(t => (
          <button key={t.id} className={`gl-tab ${tab===t.id?'active':''}`} onClick={()=>setTab(t.id)}>
            <span>{t.icon}</span> {t.label}
          </button>
        ))}
      </div>

      {/* Body */}
      <div className="gl-body">
        {/* ── Room Service ── */}
        {tab==='service' && room.kind !== 'restaurant' && (
          <div>
            <div className="gl-section-title">{t.helpTitle}</div>
            {roomBlocked && (
              <div style={{background:'#FEF2F2',border:'1px solid #FECACA',borderRadius:12,padding:'14px 16px',marginBottom:14,textAlign:'center'}}>
                <div style={{fontSize:15,fontWeight:800,color:'#B91C1C'}}>🛎 {t.roomNotOccupiedService}</div>
              </div>
            )}
            <div className="gl-service-grid">
              {services.map(s => (
                <button key={s.label} className="gl-service-btn" disabled={roomBlocked} style={roomBlocked ? {opacity:0.4,cursor:'not-allowed'} : undefined}
                  onClick={()=> roomBlocked ? null : s.label==='Wake-up Call' ? setWakeOpen(true) : s.label==='Cab Request' ? openCab() : placeService(s.label)}>
                  <span className="gl-service-icon">{s.icon}</span>
                  <span className="gl-service-label">{t.services[s.label] || s.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* ── Food Menu ── */}
        {tab==='menu' && (() => {
          if (Object.keys(menu).length === 0)
            return <div className="gl-empty">🍽<br/>{t.menuUnavailable}</div>;

          const q = menuSearch.trim().toLowerCase();
          const matches = (item) =>
            (vegFilter === 'all' || (vegFilter === 'veg') === !!item.is_veg) &&
            (!q || item.name.toLowerCase().includes(q));
          // Searching looks across the whole menu; the category chip scopes browsing
          const visibleMenu = Object.entries(menu)
            .filter(([cat]) => q ? true : (menuCat === 'all' || cat === menuCat))
            .map(([cat, items]) => [cat, items.filter(matches)])
            .filter(([, items]) => items.length > 0);

          return (
          <div>
            {roomBlocked && (
              <div style={{background:'#FEF2F2',border:'1px solid #FECACA',borderRadius:12,padding:'14px 16px',marginBottom:14,textAlign:'center'}}>
                <div style={{fontSize:15,fontWeight:800,color:'#B91C1C'}}>🛎 {t.roomNotOccupied}</div>
              </div>
            )}
            {kitchenClosed && !roomBlocked && (
              <div style={{background:'#FEF2F2',border:'1px solid #FECACA',borderRadius:12,padding:'14px 16px',marginBottom:14,textAlign:'center'}}>
                <div style={{fontSize:15,fontWeight:800,color:'#B91C1C',marginBottom:2}}>🌙 {t.notServing}</div>
                <div style={{fontSize:13,color:'#7F1D1D'}}>
                  {t.kitchenHours}: <strong>{
                    (kitchen.slots && kitchen.slots.length
                      ? kitchen.slots
                      : [{ open: kitchen.open, close: kitchen.close }]
                    ).filter(s=>s.open&&s.close).map(s => `${fmt12g(s.open)}–${fmt12g(s.close)}`).join(' · ')
                  }</strong>
                </div>
              </div>
            )}
            <div className="gl-tax-note" style={{margin:'0 0 12px',padding:'8px 12px',borderRadius:8,background:'#FFFBEB',border:'1px solid #FDE68A',color:'#92400E',fontSize:13,fontWeight:600,textAlign:'center'}}>
              ⓘ {t.taxNote}
            </div>
            {menuLoading && (
              <div style={{display:'flex',alignItems:'center',justifyContent:'center',gap:8,padding:'8px 0 12px',fontSize:13,color:'#0D9488',fontWeight:600}}>
                <span className="gl-spinner" style={{width:15,height:15,borderWidth:2,margin:0}}/> {t.translatingMenu}
              </div>
            )}
            <div className="gl-menu-tools">
              <div className="gl-menu-tools-row">
                <div className="gl-search-wrap">
                  <span>🔍</span>
                  <input value={menuSearch} onChange={e=>setMenuSearch(e.target.value)}
                    placeholder={t.searchPlaceholder} inputMode="search" />
                  {menuSearch && <button className="gl-search-clear" onClick={()=>setMenuSearch('')}>✕</button>}
                </div>
                <div className="gl-veg-seg">
                  {[['all',t.filterAll],['veg',t.filterVeg],['nonveg',t.filterNonVeg]].map(([v,label]) => (
                    <button key={v} className={vegFilter===v?'active':''} onClick={()=>setVegFilter(v)}>{label}</button>
                  ))}
                </div>
              </div>
              {!q && (
                <div className="gl-cat-chips">
                  <button className={`gl-cat-chip ${menuCat==='all'?'active':''}`} onClick={()=>setMenuCat('all')}>
                    {t.filterAll} · {Object.values(menu).reduce((s,i)=>s+i.length,0)}
                  </button>
                  {Object.entries(menu).map(([cat, items]) => (
                    <button key={cat} className={`gl-cat-chip ${menuCat===cat?'active':''}`} onClick={()=>setMenuCat(cat)}>
                      {cat} · {items.length}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {visibleMenu.length === 0 && (
              <div className="gl-empty-block" style={{marginTop:16}}>
                <div className="gl-empty-emoji">🔍</div>
                <div className="gl-empty-line">{q ? t.noMatchQuery(menuSearch.trim()) : t.noMatchFilter}</div>
                <button className="gl-empty-cta" onClick={()=>{setMenuSearch('');setVegFilter('all');setMenuCat('all');}}>{t.clearFilters}</button>
              </div>
            )}

            {visibleMenu.map(([cat, items]) => (
                <div key={cat} className="gl-menu-cat">
                  <div className="gl-cat-title">{cat}</div>
                  {items.map(item => {
                    const qty = getQty(item.id);
                    return (
                      <div key={item.id} className="gl-menu-item">
                        <div style={{display:'flex',alignItems:'center',gap:12,flex:1}}>
                          <span style={{fontSize:28,flexShrink:0}}>{item.image_emoji}</span>
                          <div style={{flex:1,minWidth:0}}>
                            <div style={{display:'flex',alignItems:'center',gap:6}}>
                              <span className="gl-item-name">{item.name}</span>
                              <span style={{fontSize:10,color:item.is_veg?'#10B981':'#EF4444',fontWeight:700}}>{item.is_veg?'●':'●'}</span>
                            </div>
                            {item.description && <div className="gl-item-desc">{item.description}</div>}
                            <div className="gl-item-price">{fmtCur(item.price)}</div>
                          </div>
                        </div>
                        <div className="gl-qty-control">
                          {kitchenClosed
                            ? <button className="gl-add-btn" disabled style={{opacity:0.4,cursor:'not-allowed'}}>{t.add}</button>
                            : qty === 0
                            ? <button className="gl-add-btn" onClick={()=>addToCart(item)}>{t.add}</button>
                            : <div className="gl-stepper">
                                <button onClick={()=>qty===1?removeFromCart(item.id):changeQty(item.id,-1)}>−</button>
                                <span>{qty}</span>
                                <button onClick={()=>changeQty(item.id,1)}>+</button>
                              </div>
                          }
                        </div>
                      </div>
                    );
                  })}
                </div>
            ))}
          </div>
          );
        })()}

        {/* ── My Orders ── */}
        {tab==='orders' && (
          <div>
            <div className="gl-orders-head">
              <span className="gl-live"><span className="gl-live-dot" /> {t.live}</span>
              <button className="gl-refresh-btn" onClick={loadOrders}>{t.refresh}</button>
            </div>

            <div className="gl-section-title" style={{marginTop:8}}>{t.foodOrders}</div>
            {orders.orders.length===0
              ? <div className="gl-empty-block">
                  <div className="gl-empty-emoji">🍽</div>
                  <div className="gl-empty-line">{t.noOrders}</div>
                  <button className="gl-empty-cta" onClick={()=>setTab('menu')}>{t.browseMenu}</button>
                </div>
              : orders.orders.map(o => (
                <div key={o.id} className="gl-order-card">
                  <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:4}}>
                    <code style={{fontSize:12,color:'var(--gray-500)',fontFamily:'monospace'}}>{o.order_number || o.id}</code>
                    <StatusPill status={o.status} t={t} />
                  </div>
                  <OrderTracker status={o.status} t={t} />
                  {o.items?.map((i,idx)=>(
                    <div key={idx} style={{display:'flex',justifyContent:'space-between',fontSize:13,padding:'3px 0'}}>
                      <span>{i.name} × {i.quantity}</span>
                      <span style={{fontWeight:600}}>₹{i.price*i.quantity}</span>
                    </div>
                  ))}
                  <div style={{borderTop:'1px solid #E5E7EB',marginTop:8,paddingTop:8,display:'flex',justifyContent:'space-between',fontSize:14,fontWeight:700}}>
                    <span>{t.total}</span><span style={{color:'#0D9488'}}>₹{o.total_amount}</span>
                  </div>
                  <div style={{fontSize:11,color:'#9CA3AF',marginTop:4}}>{fmtWhen(o.created_at)}{o.table_no ? ` · ${t.tableShort} ${o.table_no}` : ''}</div>
                  {cancelMsg[o.id] && (
                    <div className={cancelMsg[o.id].ok ? 'gl-cancel-msg ok' : 'gl-cancel-msg no'} role="status">{cancelMsg[o.id].text}</div>
                  )}
                  {o.status === 'preparing' && !cancelMsg[o.id] && <div className="gl-cancel-note">{t.inKitchenNote}</div>}
                  {(o.can_cancel ?? o.status === 'pending') && (
                    cancelAsk === o.id ? (
                      <div className="gl-cancel-ask">
                        <div className="gl-cancel-q">{t.cancelConfirm}</div>
                        <div className="gl-cancel-btns">
                          <button className="gl-cancel-keep" onClick={() => setCancelAsk(null)} disabled={cancelBusy === o.id}>{t.cancelKeep}</button>
                          <button className="gl-cancel-yes" onClick={() => cancelOrder(o.id)} disabled={cancelBusy === o.id}>{cancelBusy === o.id ? t.cancelling : t.cancelYes}</button>
                        </div>
                      </div>
                    ) : (
                      <div className="gl-cancel-row">
                        <span className="gl-cancel-hint">{t.cancelHint}</span>
                        <button className="gl-cancel-btn" onClick={() => setCancelAsk(o.id)}>{t.cancelOrder}</button>
                      </div>
                    )
                  )}
                </div>
              ))
            }

            {room.kind !== 'restaurant' && (<>
            <div className="gl-section-title" style={{marginTop:20}}>{t.serviceRequests}</div>
            {orders.requests.length===0
              ? <div className="gl-empty-block">
                  <div className="gl-empty-emoji">🛎</div>
                  <div className="gl-empty-line">{t.noRequests}</div>
                  <button className="gl-empty-cta" onClick={()=>setTab('service')}>{t.requestService}</button>
                </div>
              : orders.requests.map(r => (
                <div key={r.id} className="gl-order-card">
                  <div style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}>
                    <div>
                      <div style={{fontWeight:600,fontSize:14}}>{t.services[r.type] || r.type}</div>
                      <div style={{fontSize:11,color:'#9CA3AF',marginTop:2}}>{fmtWhen(r.created_at)}</div>
                    </div>
                    <StatusPill status={r.status} t={t} />
                  </div>
                </div>
              ))
            }
            </>)}
          </div>
        )}
      </div>

      {/* Floating Cart Button */}
      {cartCount > 0 && !showCart && (
        <button className="gl-cart-float" onClick={()=>setShowCart(true)}>
          {t.viewCart} &nbsp;·&nbsp; {cartCount} {cartCount>1?t.items:t.item} &nbsp;·&nbsp; {fmtCur(cartTotal)}
        </button>
      )}

      {/* Cart Sheet */}
      {showCart && (
        <div className="gl-cart-overlay" onClick={e=>e.target===e.currentTarget&&setShowCart(false)}>
          <div className="gl-cart-sheet">
            <div className="gl-cart-header">
              <div style={{fontWeight:700,fontSize:17}}>{t.yourCart} · {cartCount} {cartCount>1?t.items:t.item}</div>
              <div style={{display:'flex',alignItems:'center',gap:8}}>
                <button className="gl-cart-clear" onClick={()=>setCart([])}>{t.clear}</button>
                <button className="gl-cart-close" onClick={()=>setShowCart(false)}>✕</button>
              </div>
            </div>
            {cart.map(c => (
              <div key={c.foodItem} style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'12px 0',borderBottom:'1px solid #F3F4F6'}}>
                <div style={{flex:1}}>
                  <div style={{fontWeight:600,fontSize:14}}>{c.name}</div>
                  <div style={{fontSize:13,color:'#6B7280'}}>₹{c.price} {t.each}</div>
                </div>
                <div className="gl-stepper" style={{marginRight:8}}>
                  <button onClick={()=>c.quantity===1?removeFromCart(c.foodItem):changeQty(c.foodItem,-1)}>−</button>
                  <span>{c.quantity}</span>
                  <button onClick={()=>changeQty(c.foodItem,1)}>+</button>
                </div>
                <div style={{fontWeight:700,fontSize:14,color:'#0D9488',minWidth:56,textAlign:'right'}}>₹{c.price*c.quantity}</div>
              </div>
            ))}
            {room.kind === 'restaurant' && (
              <div style={{padding:'12px 0 0',fontSize:14,fontWeight:700,color:'#0F766E'}}>🍴 {t.tableShort} {room.tableNo} · {room.outletName}</div>
            )}
            <div style={{padding:'12px 0'}}>
              <label style={{display:'block',fontSize:13,fontWeight:600,color:'#374151',marginBottom:6}}>{t.instructionsLabel}</label>
              <textarea rows={2} style={{width:'100%',padding:'8px 12px',border:'1.5px solid #E5E7EB',borderRadius:8,fontFamily:'inherit',fontSize:13,resize:'none'}}
                placeholder={t.instructionsPlaceholder} value={guestNote} onChange={e=>setNote(e.target.value)} />
            </div>
            <div style={{borderTop:'2px solid #E5E7EB',paddingTop:14}}>
              <div style={{display:'flex',justifyContent:'space-between',fontWeight:700,fontSize:16,marginBottom:4}}>
                <span>{t.total}</span><span style={{color:'#0D9488'}}>{fmtCur(cartTotal)}</span>
              </div>
              <div style={{fontSize:12,color:'#92400E',marginBottom:14,textAlign:'right'}}>{t.taxNote}</div>
              <button className="gl-place-btn" onClick={placeOrder} disabled={placing}>
                {placing ? t.placing : `${t.placeOrder} · ${fmtCur(cartTotal)}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Wake-up Call time picker */}
      {wakeOpen && (
        <div className="gl-cart-overlay" onClick={e=>e.target===e.currentTarget&&setWakeOpen(false)}>
          <div className="gl-cart-sheet" style={{maxWidth:420}}>
            <div className="gl-cart-header">
              <div style={{fontWeight:700,fontSize:17}}>⏰ {t.wakeTitle}</div>
              <button className="gl-cart-close" onClick={()=>setWakeOpen(false)}>✕</button>
            </div>
            <div style={{fontSize:13.5,color:'#6B7280',lineHeight:1.6,margin:'4px 0 18px'}}>{t.wakeBody}</div>
            <input
              type="time"
              value={wakeTime}
              onChange={e=>setWakeTime(e.target.value)}
              style={{width:'100%',padding:'14px 16px',border:'1.5px solid #E5E7EB',borderRadius:10,
                fontFamily:'inherit',fontSize:22,fontWeight:700,textAlign:'center',color:'#0F2952',letterSpacing:'.04em'}}
            />
            <button className="gl-place-btn" style={{marginTop:18}} onClick={submitWake} disabled={!wakeTime}>
              {t.wakeConfirm}
            </button>
            <button onClick={()=>setWakeOpen(false)}
              style={{width:'100%',marginTop:10,padding:'12px',background:'none',border:'none',
                color:'#6B7280',fontWeight:600,fontSize:14,cursor:'pointer'}}>
              {t.wakeCancel}
            </button>
          </div>
        </div>
      )}

      {/* Cab Request — choose type → details → time */}
      {cabOpen && (
        <div className="gl-cart-overlay" onClick={e=>e.target===e.currentTarget&&setCabOpen(false)}>
          <div className="gl-cart-sheet" style={{maxWidth:440}}>
            <div className="gl-cart-header">
              <div style={{fontWeight:700,fontSize:17}}>🚕 {t.cabTitle}</div>
              <button className="gl-cart-close" onClick={()=>setCabOpen(false)}>✕</button>
            </div>

            {/* Step 1 — choose */}
            {cabStep==='choose' && (
              <div style={{display:'flex',flexDirection:'column',gap:12,marginTop:4}}>
                <div style={{fontSize:13.5,color:'#6B7280',marginBottom:2}}>{t.cabChoose}</div>
                {[
                  { key:'pickup',      icon:'📍', title:t.cabPickup, sub:t.cabPickupSub },
                  { key:'sightseeing', icon:'🗺️', title:t.cabSight,  sub:t.cabSightSub  },
                ].map(o => (
                  <button key={o.key} onClick={()=>setCabStep(o.key)}
                    style={{display:'flex',alignItems:'center',gap:14,width:'100%',textAlign:'left',
                      padding:'16px 18px',border:'1.5px solid #E5E7EB',borderRadius:12,background:'#fff',cursor:'pointer'}}>
                    <span style={{fontSize:24}}>{o.icon}</span>
                    <span><span style={{display:'block',fontWeight:700,fontSize:15,color:'#0F2952'}}>{o.title}</span>
                    <span style={{display:'block',fontSize:12.5,color:'#6B7280',marginTop:2}}>{o.sub}</span></span>
                  </button>
                ))}
              </div>
            )}

            {/* Step 2a — pickup & drop */}
            {cabStep==='pickup' && (
              <div style={{marginTop:6}}>
                <label style={{display:'block',fontSize:13,fontWeight:700,color:'#374151',margin:'8px 0 6px'}}>{t.cabFrom}</label>
                <input value={cabFrom} onChange={e=>setCabFrom(e.target.value)} placeholder={t.cabFromPh}
                  style={{width:'100%',padding:'12px 14px',border:'1.5px solid #E5E7EB',borderRadius:10,fontFamily:'inherit',fontSize:15}} />
                <label style={{display:'block',fontSize:13,fontWeight:700,color:'#374151',margin:'14px 0 6px'}}>{t.cabTo}</label>
                <input value={cabTo} onChange={e=>setCabTo(e.target.value)} placeholder={t.cabToPh}
                  style={{width:'100%',padding:'12px 14px',border:'1.5px solid #E5E7EB',borderRadius:10,fontFamily:'inherit',fontSize:15}} />
                <label style={{display:'block',fontSize:13,fontWeight:700,color:'#374151',margin:'14px 0 6px'}}>{t.cabWhen}</label>
                <input type="time" value={cabTime} onChange={e=>setCabTime(e.target.value)}
                  style={{width:'100%',padding:'12px 14px',border:'1.5px solid #E5E7EB',borderRadius:10,fontFamily:'inherit',fontSize:18,fontWeight:700,textAlign:'center',color:'#0F2952'}} />
                <button className="gl-place-btn" style={{marginTop:18}} onClick={submitCab}
                  disabled={!cabFrom.trim()||!cabTo.trim()||!cabTime}>{t.cabConfirm}</button>
                <button onClick={()=>setCabStep('choose')} style={{width:'100%',marginTop:10,padding:'10px',background:'none',border:'none',color:'#6B7280',fontWeight:600,fontSize:14,cursor:'pointer'}}>← {t.cabBack}</button>
              </div>
            )}

            {/* Step 2b — sightseeing */}
            {cabStep==='sightseeing' && (
              <div style={{marginTop:6}}>
                <label style={{display:'block',fontSize:13,fontWeight:700,color:'#374151',margin:'8px 0 6px'}}>{t.cabDetails}</label>
                <textarea rows={3} value={cabText} onChange={e=>setCabText(e.target.value)} placeholder={t.cabTextPh}
                  style={{width:'100%',padding:'12px 14px',border:'1.5px solid #E5E7EB',borderRadius:10,fontFamily:'inherit',fontSize:15,resize:'vertical'}} />
                <label style={{display:'block',fontSize:13,fontWeight:700,color:'#374151',margin:'14px 0 6px'}}>{t.cabWhen}</label>
                <input type="time" value={cabTime} onChange={e=>setCabTime(e.target.value)}
                  style={{width:'100%',padding:'12px 14px',border:'1.5px solid #E5E7EB',borderRadius:10,fontFamily:'inherit',fontSize:18,fontWeight:700,textAlign:'center',color:'#0F2952'}} />
                <button className="gl-place-btn" style={{marginTop:18}} onClick={submitCab}
                  disabled={!cabText.trim()||!cabTime}>{t.cabConfirm}</button>
                <button onClick={()=>setCabStep('choose')} style={{width:'100%',marginTop:10,padding:'10px',background:'none',border:'none',color:'#6B7280',fontWeight:600,fontSize:14,cursor:'pointer'}}>← {t.cabBack}</button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default GuestLanding;
