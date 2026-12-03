import React, { useState, useEffect, useRef } from 'react';
import QRCode from 'qrcode';
import toast from 'react-hot-toast';
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
import { Media } from '@capacitor-community/media';
import api from '../../utils/api';
import { PageHeader, Spinner, Modal } from '../../components/shared/UI';

const ROOM_TYPES = ['Standard','Deluxe','Suite','Executive Suite','Villa'];
// QR codes get physically printed and stuck on doors, so a wrong base URL is
// unrecoverable. Mirror the backend guard: ignore an unset value or a
// vercel.app/localhost preview URL and fall back to the real domain.
const _envUrl = process.env.REACT_APP_CLIENT_URL;
const CLIENT_URL = (_envUrl && !/vercel\.app|localhost/i.test(_envUrl))
  ? _envUrl.replace(/\/+$/, '')
  : 'https://stayxpulse.sunver.in';

// Single QR Card component
const QRCard = ({ room, hotel, onDelete, onView, onEditWifi, onRename, resto = false }) => {
  const canvasRef = useRef(null);
  const [qrDataUrl, setQrDataUrl] = useState('');

  useEffect(() => {
    const url = `${CLIENT_URL}/guest/${room.qr_token}`;
    QRCode.toDataURL(url, {
      width: 200, margin: 1,
      color: { dark: '#0F766E', light: '#FFFFFF' },
    }).then(setQrDataUrl).catch(console.error);
  }, [room.qr_token]);

  const downloadQR = async () => {
    if (!qrDataUrl) return;

    const W = 480, H = 680;
    const S = 4; // super-sample: render at 4× so the printed QR + logo stay crisp
    const canvas = document.createElement('canvas');
    canvas.width = W * S; canvas.height = H * S;
    const ctx = canvas.getContext('2d');
    ctx.scale(S, S);                       // keep drawing in logical W×H coordinates
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const cx = W / 2;

    const loadImg = (src, cors) => new Promise(resolve => {
      const im = new Image();
      if (cors) im.crossOrigin = 'anonymous';
      im.onload = () => resolve(im);
      im.onerror = () => resolve(null);
      im.src = src;
    });
    const roundRect = (x, y, w, h, r) => {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + w, y, x + w, y + h, r);
      ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + w, y, r);
      ctx.closePath();
    };

    // Background
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, W, H);

    // Emerald header
    const grad = ctx.createLinearGradient(0, 0, W, 190);
    grad.addColorStop(0, '#0A3B34');
    grad.addColorStop(0.55, '#0F766E');
    grad.addColorStop(1, '#14B8A6');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, 190);

    // Logo circle (hotel logo if reachable, else the hotel's initial)
    const r = 52, cyLogo = 68;
    const logo = (hotel?.logoUrl && /^https?:\/\//.test(hotel.logoUrl)) ? await loadImg(hotel.logoUrl, true) : null;
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cyLogo, r, 0, Math.PI * 2);
    ctx.closePath();
    ctx.fillStyle = 'rgba(255,255,255,0.16)';
    ctx.fill();
    if (logo) { ctx.clip(); ctx.drawImage(logo, cx - r, cyLogo - r, r * 2, r * 2); }
    ctx.restore();
    if (!logo) {
      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 46px Arial';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText((hotel?.hotelName || 'H').trim().charAt(0).toUpperCase(), cx, cyLogo + 1);
      ctx.textBaseline = 'alphabetic';
    }
    ctx.beginPath();
    ctx.arc(cx, cyLogo, r, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,255,255,0.45)';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Hotel name + phone
    ctx.textAlign = 'center';
    ctx.fillStyle = '#FFFFFF';
    ctx.font = 'bold 25px Arial';
    ctx.fillText(hotel?.hotelName || 'Your Hotel', cx, 150);
    if (hotel?.phone) {
      ctx.font = '14px Arial';
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.fillText(`Call ${hotel.phone}`, cx, 174);
    }

    // Room / restaurant name (a long restaurant name is shrunk to fit)
    ctx.fillStyle = '#0F766E';
    if (resto) {
      const big = `Table ${room.table_no}`;
      let size = 30;
      do { ctx.font = `bold ${size}px Arial`; size -= 2; } while (ctx.measureText(big).width > W - 40 && size > 14);
      ctx.fillText(big, cx, 246);
      ctx.fillStyle = '#6B7280';
      size = 15;
      do { ctx.font = `${size}px Arial`; size -= 1; } while (ctx.measureText(room.outlet_name || '').width > W - 40 && size > 10);
      ctx.fillText(room.outlet_name || 'Restaurant', cx, 271);
    } else {
      ctx.font = 'bold 30px Arial';
      ctx.fillText(`Room ${room.number}`, cx, 246);
      ctx.fillStyle = '#6B7280';
      ctx.font = '14px Arial';
      ctx.fillText([room.floor && `Floor ${room.floor}`, room.type].filter(Boolean).join('   ·   '), cx, 271);
    }

    // QR framed
    const qrSize = 250, qrX = (W - qrSize) / 2, qrY = 300;
    ctx.fillStyle = '#F5F8F7';
    roundRect(qrX - 18, qrY - 18, qrSize + 36, qrSize + 36, 18); ctx.fill();
    ctx.strokeStyle = '#D9E7E3'; ctx.lineWidth = 1.5;
    roundRect(qrX - 18, qrY - 18, qrSize + 36, qrSize + 36, 18); ctx.stroke();
    // High-resolution QR generated just for the download — the on-screen preview
    // is only 200px, far too low to print without blur. Rendered at the exact
    // device size (qrSize × S) so it stays pixel-crisp. High error-correction
    // keeps it scannable even after printing/lamination.
    const hqQr = await QRCode.toDataURL(`${CLIENT_URL}/guest/${room.qr_token}`, {
      width: qrSize * S, margin: 1, errorCorrectionLevel: 'H',
      color: { dark: '#0F766E', light: '#FFFFFF' },
    }).catch(() => qrDataUrl);
    ctx.imageSmoothingEnabled = false;     // keep the QR modules razor-sharp
    const qr = await loadImg(hqQr, false);
    if (qr) ctx.drawImage(qr, qrX, qrY, qrSize, qrSize);
    ctx.imageSmoothingEnabled = true;

    // Instruction
    ctx.textAlign = 'center';
    ctx.fillStyle = '#0F766E';
    ctx.font = 'bold 16px Arial';
    ctx.fillText(resto ? 'Scan to see the Menu & Order' : 'Scan to Order Food & Request Services', cx, qrY + qrSize + 54);
    ctx.fillStyle = '#9CA3AF';
    ctx.font = '13px Arial';
    ctx.fillText('Point your phone camera at the code above', cx, qrY + qrSize + 78);

    // Footer — product line + full legal company name
    ctx.fillStyle = '#0F766E';
    ctx.font = 'bold 12px Arial';
    ctx.fillText('Powered by StayXPulse', cx, H - 40);
    ctx.fillStyle = '#6B7280';
    ctx.font = '11px Arial';
    ctx.fillText('A product of Sunver Coresynergy Solutions Pvt Ltd', cx, H - 22);

    const fileName = resto
      ? `QR_Table_${String(room.table_no).replace(/[^a-z0-9]/gi, '_')}_${String(room.outlet_name || 'Restaurant').replace(/[^a-z0-9]/gi, '_')}.png`
      : `QR_Room_${room.number}_${(hotel?.hotelName || 'Hotel').replace(/[^a-z0-9]/gi, '_')}.png`;
    const what = resto ? `Table ${room.table_no} (${room.outlet_name})` : `Room ${room.number}`;
    const dataUrl  = canvas.toDataURL('image/png');

    // Native (Android/iOS): the browser <a download> trick does nothing inside a
    // Capacitor WebView. Save the PNG straight to the photo gallery in one tap.
    if (Capacitor.isNativePlatform()) {
      try {
        await Media.savePhoto({ path: dataUrl });   // accepts a base64 data URI
        toast.success(`QR for ${what} saved to your gallery ✅`);
      } catch (e) {
        // If a direct gallery save is blocked (e.g. permission denied), fall
        // back to the OS share/save sheet so the QR is never stuck in the app.
        console.error('Gallery save failed, falling back to share:', e);
        try {
          const written = await Filesystem.writeFile({
            path: fileName, data: dataUrl.split(',')[1], directory: Directory.Cache,
          });
          await Share.share({ title: `QR — ${what}`, files: [written.uri], dialogTitle: 'Save or share QR code' });
        } catch (e2) {
          if (!/cancel/i.test(e2?.message || '')) {
            toast.error('Could not save QR: ' + (e2?.message || e?.message || 'unknown error'));
          }
        }
      }
      return;
    }

    // Web: normal browser download.
    const link = document.createElement('a');
    link.download = fileName;
    link.href = dataUrl;
    link.click();
    toast.success(`QR for ${what} downloaded!`);
  };

  return (
    <div style={{background:'var(--surface)',border:'1px solid var(--border)',borderRadius:16,padding:20,textAlign:'center',position:'relative'}}>
      <button onClick={() => onView(room)} title={resto ? "View this table's orders" : "View this room's orders & requests"}
        style={{display:'inline-block',padding:'4px 14px',background:resto?'#FEF3C7':'var(--brand-light)',color:resto?'#B45309':'var(--brand)',border:'none',borderRadius:20,fontSize:13,fontWeight:700,marginBottom:12,cursor:'pointer',maxWidth:'100%',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>
        {resto ? `🍴 Table ${room.table_no}` : `Room ${room.number}`} ›
      </button>
      <div style={{width:160,height:160,margin:'0 auto 12px',border:'2px solid var(--border)',borderRadius:10,display:'flex',alignItems:'center',justifyContent:'center',overflow:'hidden',background:'#fff'}}>
        {qrDataUrl
          ? <img src={qrDataUrl} alt="QR" style={{width:148,height:148}} />
          : <Spinner size={32} />}
      </div>
      {resto ? (
        <div style={{fontSize:13,fontWeight:600,color:'var(--gray-700)',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}} title={room.outlet_name}>{room.outlet_name} · menu &amp; ordering</div>
      ) : (<>
        <div style={{fontSize:13,fontWeight:600,color:'var(--gray-700)'}}>{room.floor || '—'} · {room.type}</div>
        <div style={{fontSize:12,color:room.wifi_ssid?'var(--brand)':'var(--gray-400)',marginTop:4}}>
          📶 {room.wifi_ssid ? room.wifi_ssid : 'No WiFi set'}
        </div>
      </>)}
      <div style={{display:'flex',gap:8,justifyContent:'center',marginTop:12,flexWrap:'wrap'}}>
        <button className="btn btn-sm btn-brand" onClick={downloadQR} disabled={!qrDataUrl}>⬇ Download</button>
        <button className="btn btn-sm btn-outline"
          onClick={() => window.open(`/guest/${room.qr_token}`, '_blank')}>Preview</button>
        {resto
          ? <button className="btn btn-sm btn-outline" onClick={() => onRename(room)}>✏️ Edit</button>
          : <button className="btn btn-sm btn-outline" onClick={() => onEditWifi(room)}>📶 WiFi</button>}
        <button className="btn btn-sm" style={{background:'var(--danger-light)',color:'var(--danger)',border:'1px solid var(--danger)',borderRadius:8,padding:'5px 10px',fontSize:12,cursor:'pointer'}}
          onClick={() => onDelete(room)}>🗑</button>
      </div>
    </div>
  );
};

const QRManagement = () => {
  const [rooms,   setRooms]   = useState([]);
  const [loading, setLoading] = useState(true);
  const [hotel,   setHotel]   = useState(null);
  const [showAdd, setShowAdd] = useState(false);
  const [delRoom, setDelRoom] = useState(null);
  const [saving,  setSaving]  = useState(false);
  const [form,    setForm]    = useState({ number:'', floor:'', type:'Standard', wifiSsid:'', wifiPassword:'' });
  const [editRoom, setEditRoom] = useState(null);                 // room being WiFi-edited
  // Restaurant QR: the hotel adds its restaurant tables like rooms; each table gets its own QR
  const [restos,    setRestos]    = useState([]);                 // table rows (kind = restaurant)
  const [addTable,  setAddTable]  = useState(null);               // { outlet, table } while the Add Table form is open
  const [editTable, setEditTable] = useState(null);               // { id, outlet, table }
  const [renameOutlet, setRenameOutlet] = useState(null);         // { from, to }
  const [delResto,  setDelResto]  = useState(null);
  const outlets = [...new Set(restos.map(r => r.outlet_name).filter(Boolean))];
  const loadRestos = async () => {
    try { const r = await api.get('/hotel/rooms', { params: { kind: 'restaurant' } }); setRestos(r.data.data || []); }
    catch { /* the room list still shows */ }
  };
  const openAddTable = (outlet) => setAddTable({ outlet: outlet ?? outlets[0] ?? '', table: '' });
  const handleAddTable = async (e) => {
    e.preventDefault();
    const outlet = addTable.outlet.trim(), table = addTable.table.trim();
    if (!outlet) { toast.error('Restaurant name is required'); return; }
    if (!table)  { toast.error('Table number or name is required'); return; }
    setSaving(true);
    try {
      await api.post('/hotel/restaurants/tables', { outlet, table });
      toast.success(`Table ${table} created! QR generated.`);
      setAddTable({ outlet, table: '' });   // stay open with the same restaurant for the next table
      loadRestos();
    } catch (err) { toast.error(err.response?.data?.message || 'Could not create the table'); }
    finally { setSaving(false); }
  };
  const handleEditTable = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.patch(`/hotel/restaurants/tables/${editTable.id}`, { outlet: editTable.outlet, table: editTable.table });
      toast.success('Table saved');
      setEditTable(null); loadRestos();
    } catch (err) { toast.error(err.response?.data?.message || 'Could not save'); }
    finally { setSaving(false); }
  };
  const handleRenameOutlet = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.post('/hotel/restaurants/rename', { from: renameOutlet.from, to: renameOutlet.to });
      toast.success('Restaurant name saved on all its tables');
      setRenameOutlet(null); loadRestos();
    } catch (err) { toast.error(err.response?.data?.message || 'Could not rename'); }
    finally { setSaving(false); }
  };
  const handleDeleteResto = async () => {
    try {
      await api.delete(`/hotel/restaurants/tables/${delResto.id}`);
      toast.success(`Table ${delResto.table_no} QR removed`);
      setDelResto(null); loadRestos();
    } catch { toast.error('Failed to remove'); }
  };
  const [wifiForm, setWifiForm] = useState({ wifiSsid:'', wifiPassword:'' });

  const openEditWifi = (room) => {
    setEditRoom(room);
    setWifiForm({ wifiSsid: room.wifi_ssid || '', wifiPassword: room.wifi_password || '' });
  };
  const saveWifi = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.patch(`/hotel/rooms/${editRoom.id}`, wifiForm);
      toast.success(`WiFi updated for Room ${editRoom.number}`);
      setEditRoom(null);
      const { data } = await api.get('/hotel/rooms');
      setRooms(data.data || []);
    } catch (err) {
      toast.error(err.response?.data?.message || 'Could not update WiFi');
    } finally { setSaving(false); }
  };

  // Per-room activity viewer
  const [viewRoom,     setViewRoom]     = useState(null);
  const [activity,     setActivity]     = useState({ orders: [], requests: [] });
  const [actLoading,   setActLoading]   = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing,     setClearing]     = useState(false);

  const openActivity = async (room) => {
    setViewRoom(room); setConfirmClear(false); setActLoading(true);
    setActivity({ orders: [], requests: [] });
    try {
      const r = await api.get(`/hotel/rooms/${room.id}/activity`);
      setActivity({ orders: r.data.data.orders || [], requests: r.data.data.requests || [] });
    } catch { toast.error('Failed to load room activity'); }
    finally { setActLoading(false); }
  };

  const handleClearGuest = async () => {
    setClearing(true);
    try {
      await api.post(`/hotel/rooms/${viewRoom.id}/clear-guest`);
      toast.success(`Room ${viewRoom.number}: guest's My Orders cleared (your records are kept)`);
      setConfirmClear(false);
    } catch { toast.error('Failed to clear'); }
    finally { setClearing(false); }
  };

  const fmtDT = d => d ? new Date(d).toLocaleString('en-IN',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit',hour12:true}) : '—';
  const inr   = n => `₹${Number(n||0).toLocaleString('en-IN')}`;

  const loadRooms = async () => {
    try {
      const [rRes, meRes] = await Promise.all([api.get('/hotel/rooms'), api.get('/auth/me')]);
      setRooms(rRes.data.data);
      setHotel(meRes.data.user?.hotel);
    } catch { toast.error('Failed to load rooms'); }
    finally  { setLoading(false); }
  };

  useEffect(() => { loadRooms(); loadRestos(); }, []);

  const handleAdd = async (e) => {
    e.preventDefault();
    if (!form.number.trim()) { toast.error('Room number is required'); return; }
    setSaving(true);
    try {
      await api.post('/hotel/rooms', form);
      toast.success(`Room ${form.number} created! QR generated.`);
      setForm({ number:'', floor:'', type:'Standard', wifiSsid:'', wifiPassword:'' });
      setShowAdd(false);
      loadRooms();
    } catch (err) { toast.error(err.response?.data?.message || 'Failed to add room'); }
    finally { setSaving(false); }
  };

  const handleDelete = async () => {
    try {
      await api.delete(`/hotel/rooms/${delRoom.id}`);
      toast.success(`Room ${delRoom.number} deleted`);
      setDelRoom(null);
      loadRooms();
    } catch { toast.error('Failed to delete'); }
  };

  return (
    <div>
      <PageHeader
        title="QR Management"
        subtitle="Each room gets a unique QR code guests scan to order or request services"
        action={<button className="btn btn-brand" onClick={() => setShowAdd(true)}>+ Add Room</button>}
      />

      {loading ? <Spinner /> : rooms.length === 0 ? (
        <div style={{textAlign:'center',padding:'80px 20px'}}>
          <div style={{fontSize:56,marginBottom:12}}>📱</div>
          <div style={{fontSize:18,fontWeight:700,color:'var(--gray-700)',marginBottom:6}}>No rooms yet</div>
          <div style={{fontSize:14,color:'var(--gray-400)',marginBottom:20}}>Add your first room to generate a QR code</div>
          <button className="btn btn-brand" onClick={() => setShowAdd(true)}>+ Add First Room</button>
        </div>
      ) : (
        <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(220px,1fr))',gap:16}}>
          {rooms.map(r => <QRCard key={r.id} room={r} hotel={hotel} onDelete={setDelRoom} onView={openActivity} onEditWifi={openEditWifi} />)}
        </div>
      )}

      {/* ── Restaurant QR ── */}
      <div style={{marginTop:36,paddingTop:22,borderTop:'1px solid var(--border)'}}>
        <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-end',gap:12,flexWrap:'wrap',marginBottom:14}}>
          <div>
            <h2 style={{fontSize:20,fontWeight:800,margin:0}}>🍴 Restaurant QR</h2>
            <div style={{fontSize:13.5,color:'var(--gray-500)',marginTop:4,maxWidth:680,lineHeight:1.5}}>
              Add your restaurant's tables, the same way as rooms: each table gets its own QR to place on it. Customers scan it, see the menu under your restaurant's name and order. The order arrives as a <strong>Resto order</strong> with the table number, and with HMX it lands on that table on the HMX POS.
            </div>
          </div>
          <button className="btn btn-brand" onClick={() => openAddTable()}>+ Add Table</button>
        </div>
        {restos.length === 0 ? (
          <div style={{textAlign:'center',padding:'28px 20px',border:'1.5px dashed var(--border)',borderRadius:14,color:'var(--gray-500)',fontSize:14}}>
            No restaurant tables yet. Press <strong>+ Add Table</strong>, enter your restaurant's name and the table number or name you use (for example T1, 4, Pool 1).
          </div>
        ) : outlets.concat(restos.some(r => !r.outlet_name) ? [''] : []).map(outlet => (
          <div key={outlet || '-'} style={{marginBottom:22}}>
            <div style={{display:'flex',alignItems:'center',gap:10,flexWrap:'wrap',marginBottom:10}}>
              <div style={{fontSize:16,fontWeight:800,color:'#B45309'}}>{outlet || 'Restaurant'}</div>
              <span style={{fontSize:12.5,color:'var(--gray-400)'}}>{restos.filter(r => (r.outlet_name || '') === outlet).length} table{restos.filter(r => (r.outlet_name || '') === outlet).length === 1 ? '' : 's'}</span>
              {outlet && <button className="btn btn-sm btn-outline" onClick={() => setRenameOutlet({ from: outlet, to: outlet })}>✏️ Rename</button>}
              <button className="btn btn-sm btn-outline" onClick={() => openAddTable(outlet)}>+ Table</button>
            </div>
            <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(220px,1fr))',gap:16}}>
              {restos.filter(r => (r.outlet_name || '') === outlet).map(r => (
                <QRCard key={r.id} room={r} hotel={hotel} resto onDelete={setDelResto} onView={openActivity}
                  onRename={(x) => setEditTable({ id: x.id, outlet: x.outlet_name || '', table: x.table_no || '' })} />
              ))}
            </div>
          </div>
        ))}
      </div>

      {/* Add restaurant table */}
      <Modal open={!!addTable} onClose={() => setAddTable(null)} title="Add Table & Generate QR">
        {addTable && (
          <form onSubmit={handleAddTable}>
            <div className="form-group">
              <label className="form-label">Restaurant name *</label>
              <input className="form-control" placeholder="e.g. Sea Breeze Restaurant" maxLength={60} list="sxp-outlets" autoFocus={!addTable.outlet}
                value={addTable.outlet} onChange={e => setAddTable(f => ({ ...f, outlet: e.target.value }))} />
              <datalist id="sxp-outlets">{outlets.map(o => <option key={o} value={o} />)}</datalist>
            </div>
            <div className="form-group">
              <label className="form-label">Table number / name *</label>
              <input className="form-control" placeholder="e.g. T1, 4, Pool 1" maxLength={20} autoFocus={!!addTable.outlet}
                value={addTable.table} onChange={e => setAddTable(f => ({ ...f, table: e.target.value }))} />
            </div>
            <div style={{background:'#FEF3C7',borderRadius:8,padding:'10px 14px',fontSize:13,color:'#92400E',marginBottom:20,lineHeight:1.5}}>
              💡 Use the same table number / name as on your HMX POS, so orders land on that table there. The QR opens your menu with <strong>{addTable.outlet.trim() || 'your restaurant name'}</strong> and <strong>Table {addTable.table.trim() || '…'}</strong> on top. After saving, the form stays open for the next table.
            </div>
            <div className="modal-footer">
              <button type="button" className="btn btn-outline" onClick={() => setAddTable(null)}>Done</button>
              <button type="submit" className="btn btn-brand" disabled={saving}>{saving ? 'Generating…' : '📱 Generate QR'}</button>
            </div>
          </form>
        )}
      </Modal>

      {/* Edit a restaurant table */}
      <Modal open={!!editTable} onClose={() => setEditTable(null)} title="Edit table">
        {editTable && (
          <form onSubmit={handleEditTable}>
            <div className="form-group">
              <label className="form-label">Restaurant name *</label>
              <input className="form-control" maxLength={60} list="sxp-outlets" value={editTable.outlet}
                onChange={e => setEditTable(f => ({ ...f, outlet: e.target.value }))} />
            </div>
            <div className="form-group">
              <label className="form-label">Table number / name *</label>
              <input className="form-control" maxLength={20} autoFocus value={editTable.table}
                onChange={e => setEditTable(f => ({ ...f, table: e.target.value }))} />
            </div>
            <div style={{fontSize:12.5,color:'var(--gray-500)',marginBottom:16}}>The QR already on the table keeps working. Download it again if you want the new name printed on the card.</div>
            <div className="modal-footer">
              <button type="button" className="btn btn-outline" onClick={() => setEditTable(null)}>Cancel</button>
              <button type="submit" className="btn btn-brand" disabled={saving || !editTable.outlet.trim() || !editTable.table.trim()}>{saving ? 'Saving…' : 'Save'}</button>
            </div>
          </form>
        )}
      </Modal>

      {/* Rename a restaurant (all its tables) */}
      <Modal open={!!renameOutlet} onClose={() => setRenameOutlet(null)} title="Rename restaurant">
        {renameOutlet && (
          <form onSubmit={handleRenameOutlet}>
            <div className="form-group">
              <label className="form-label">Restaurant name *</label>
              <input className="form-control" autoFocus maxLength={60} value={renameOutlet.to}
                onChange={e => setRenameOutlet(r => ({ ...r, to: e.target.value }))} />
            </div>
            <div style={{fontSize:12.5,color:'var(--gray-500)',marginBottom:16}}>All tables of {renameOutlet.from} take the new name. Their printed QRs keep working.</div>
            <div className="modal-footer">
              <button type="button" className="btn btn-outline" onClick={() => setRenameOutlet(null)}>Cancel</button>
              <button type="submit" className="btn btn-brand" disabled={saving || !renameOutlet.to.trim()}>{saving ? 'Saving…' : 'Save'}</button>
            </div>
          </form>
        )}
      </Modal>

      {/* Remove a restaurant table QR */}
      <Modal open={!!delResto} onClose={() => setDelResto(null)} title="Remove table QR?" width={400}>
        <p style={{fontSize:14,color:'var(--gray-600)',marginBottom:24}}>
          Remove the QR for <strong>Table {delResto?.table_no}</strong> ({delResto?.outlet_name})? It stops working immediately. Its past orders stay in your Food Orders and reports.
        </p>
        <div className="modal-footer">
          <button className="btn btn-outline" onClick={() => setDelResto(null)}>Cancel</button>
          <button className="btn btn-danger" onClick={handleDeleteResto}>Yes, Remove</button>
        </div>
      </Modal>

      {/* Add Room Modal */}
      <Modal open={showAdd} onClose={() => setShowAdd(false)} title="Add Room & Generate QR">
        <form onSubmit={handleAdd}>
          <div className="form-group">
            <label className="form-label">Room Number *</label>
            <input className="form-control" placeholder="e.g. 101, Suite-A, PH1" autoFocus
              value={form.number} onChange={e => setForm(f=>({...f,number:e.target.value}))} />
          </div>
          <div className="form-row">
            <div className="form-group">
              <label className="form-label">Floor</label>
              <input className="form-control" placeholder="e.g. Ground, 1st, 2nd"
                value={form.floor} onChange={e => setForm(f=>({...f,floor:e.target.value}))} />
            </div>
            <div className="form-group">
              <label className="form-label">Room Type</label>
              <select className="form-control" value={form.type} onChange={e => setForm(f=>({...f,type:e.target.value}))}>
                {ROOM_TYPES.map(t => <option key={t}>{t}</option>)}
              </select>
            </div>
          </div>
          <div className="form-row">
            <div className="form-group">
              <label className="form-label">WiFi Name <span style={{color:'var(--gray-400)',fontWeight:400}}>(optional)</span></label>
              <input className="form-control" placeholder="e.g. JaiGanesh_101"
                value={form.wifiSsid} onChange={e => setForm(f=>({...f,wifiSsid:e.target.value}))} />
            </div>
            <div className="form-group">
              <label className="form-label">WiFi Password <span style={{color:'var(--gray-400)',fontWeight:400}}>(optional)</span></label>
              <input className="form-control" placeholder="Shown to the guest"
                value={form.wifiPassword} onChange={e => setForm(f=>({...f,wifiPassword:e.target.value}))} />
            </div>
          </div>
          <div style={{background:'var(--brand-light)',borderRadius:8,padding:'10px 14px',fontSize:13,color:'var(--brand)',marginBottom:20}}>
            💡 A unique QR code will be generated automatically. The QR opens a guest page with your hotel name, room number{form.wifiSsid ? ' and WiFi details' : ''}.
          </div>
          <div className="modal-footer">
            <button type="button" className="btn btn-outline" onClick={() => setShowAdd(false)}>Cancel</button>
            <button type="submit" className="btn btn-brand" disabled={saving}>{saving ? 'Generating…' : '📱 Generate QR'}</button>
          </div>
        </form>
      </Modal>

      {/* Edit WiFi Modal */}
      <Modal open={!!editRoom} onClose={() => setEditRoom(null)} title={editRoom ? `WiFi — Room ${editRoom.number}` : 'WiFi'}>
        <form onSubmit={saveWifi}>
          <div className="form-group">
            <label className="form-label">WiFi Name</label>
            <input className="form-control" placeholder="e.g. JaiGanesh_101" autoFocus
              value={wifiForm.wifiSsid} onChange={e => setWifiForm(f=>({...f,wifiSsid:e.target.value}))} />
          </div>
          <div className="form-group">
            <label className="form-label">WiFi Password</label>
            <input className="form-control" placeholder="Shown to the guest"
              value={wifiForm.wifiPassword} onChange={e => setWifiForm(f=>({...f,wifiPassword:e.target.value}))} />
          </div>
          <div style={{fontSize:12,color:'var(--gray-500)',marginBottom:16}}>Leave both blank to remove WiFi from this room.</div>
          <div className="modal-footer">
            <button type="button" className="btn btn-outline" onClick={() => setEditRoom(null)}>Cancel</button>
            <button type="submit" className="btn btn-brand" disabled={saving}>{saving ? 'Saving…' : 'Save WiFi'}</button>
          </div>
        </form>
      </Modal>

      {/* Room Activity + Clear */}
      <Modal open={!!viewRoom} onClose={() => setViewRoom(null)} title={viewRoom ? (viewRoom.kind === 'restaurant' ? `Table ${viewRoom.table_no} · ${viewRoom.outlet_name} · Resto orders` : `Room ${viewRoom.number} · Orders & Requests`) : ''}>
        {actLoading ? <div style={{padding:'30px 0',textAlign:'center'}}><Spinner /></div> : (
          <div>
            {/* Food Orders */}
            <div style={{fontSize:13,fontWeight:700,color:'var(--gray-700)',textTransform:'uppercase',letterSpacing:'.04em',margin:'0 0 8px'}}>🍽 Food Orders</div>
            {activity.orders.length === 0
              ? <div style={{fontSize:13,color:'var(--gray-400)',padding:'4px 0 16px'}}>No food orders.</div>
              : <div style={{marginBottom:18}}>{activity.orders.map(o => (
                  <div key={o.id} style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',padding:'10px 0',borderBottom:'1px solid var(--border)'}}>
                    <div>
                      <div style={{fontSize:13.5,fontWeight:600}}>{(o.items||[]).map(i=>`${i.name} ×${i.quantity}`).join(', ') || 'Order'}</div>
                      <div style={{fontSize:12,color:'var(--gray-400)',marginTop:2}}>{fmtDT(o.created_at)} · {o.status}{o.table_no ? ` · Table ${o.table_no}` : ''}</div>
                    </div>
                    <div style={{fontSize:13.5,fontWeight:700,color:'var(--brand)',whiteSpace:'nowrap',marginLeft:10}}>{inr(o.total_amount)}</div>
                  </div>
                ))}</div>}

            {viewRoom?.kind !== 'restaurant' && (<>
            {/* Service Requests */}
            <div style={{fontSize:13,fontWeight:700,color:'var(--gray-700)',textTransform:'uppercase',letterSpacing:'.04em',margin:'8px 0 8px'}}>🛎 Service Requests</div>
            {activity.requests.length === 0
              ? <div style={{fontSize:13,color:'var(--gray-400)',padding:'4px 0 8px'}}>No service requests.</div>
              : <div>{activity.requests.map(s => (
                  <div key={s.id} style={{padding:'10px 0',borderBottom:'1px solid var(--border)'}}>
                    <div style={{fontSize:13.5,fontWeight:600}}>{s.type}</div>
                    <div style={{fontSize:12,color:'var(--gray-400)',marginTop:2}}>
                      {fmtDT(s.created_at)} · {s.status}
                      {s.scheduled_for && <span style={{color:'#B45309',fontWeight:700}}> · ⏰ {fmtDT(s.scheduled_for)}</span>}
                    </div>
                  </div>
                ))}</div>}

            {/* Clear guest view */}
            <div style={{marginTop:22,borderTop:'1px solid var(--border)',paddingTop:16}}>
              {!confirmClear ? (
                <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:12,flexWrap:'wrap'}}>
                  <div style={{fontSize:12.5,color:'var(--gray-400)',lineHeight:1.5,flex:1,minWidth:180}}>
                    Emptying the guest's <strong>My Orders</strong> gives the next guest a clean slate. Your dashboard, analytics and revenue keep everything.
                  </div>
                  <button className="btn btn-sm" style={{background:'var(--danger-light)',color:'var(--danger)',border:'1px solid var(--danger)'}}
                    onClick={() => setConfirmClear(true)}>Clear guest view</button>
                </div>
              ) : (
                <div style={{background:'var(--danger-light)',borderRadius:8,padding:'12px 14px'}}>
                  <div style={{fontSize:13,color:'var(--gray-700)',marginBottom:12}}>
                    Clear the guest's My Orders for <strong>Room {viewRoom?.number}</strong>? This only resets what the guest sees — nothing is deleted from your side.
                  </div>
                  <div style={{display:'flex',gap:8,justifyContent:'flex-end'}}>
                    <button className="btn btn-sm btn-outline" onClick={() => setConfirmClear(false)} disabled={clearing}>Cancel</button>
                    <button className="btn btn-sm btn-danger" onClick={handleClearGuest} disabled={clearing}>{clearing ? 'Clearing…' : 'Yes, clear guest view'}</button>
                  </div>
                </div>
              )}
            </div>
            </>)}
          </div>
        )}
      </Modal>

      {/* Delete Confirm */}
      <Modal open={!!delRoom} onClose={() => setDelRoom(null)} title="Delete Room?" width={400}>
        <p style={{fontSize:14,color:'var(--gray-600)',marginBottom:24}}>
          Are you sure you want to delete <strong>Room {delRoom?.number}</strong>? The QR code will stop working immediately.
        </p>
        <div className="modal-footer">
          <button className="btn btn-outline" onClick={() => setDelRoom(null)}>Cancel</button>
          <button className="btn btn-danger" onClick={handleDelete}>Yes, Delete</button>
        </div>
      </Modal>
    </div>
  );
};

export default QRManagement;
