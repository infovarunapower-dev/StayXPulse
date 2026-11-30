import React, { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../../utils/api';
import { PageHeader, Card, CardHeader, Btn, ConfirmDialog, PageSkeleton } from '../../components/shared/UI';

// Integrations → HMX. The hotel makes its own key here and pastes it into HMX
// (Settings → Integrations → StayXPulse). Room QR food orders then land on
// the guest's room bill in HMX, and HMX uses this menu as its restaurant menu.

const HMX_SETTINGS = 'Settings → Integrations → StayXPulse';

// "10 seconds ago" / "3 minutes ago" / "2 hours ago" / "5 days ago"
function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  const fmt = (n, w) => `${n} ${w}${n === 1 ? '' : 's'} ago`;
  if (s < 60) return fmt(s, 'second');
  if (s < 3600) return fmt(Math.round(s / 60), 'minute');
  if (s < 86400) return fmt(Math.round(s / 3600), 'hour');
  return fmt(Math.round(s / 86400), 'day');
}

const dateOf = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '');

// HMX polls about every 10 seconds; quiet for 5 minutes = not connected now.
const LIVE_WINDOW_MS = 5 * 60 * 1000;

function StatusLine({ info }) {
  if (!info) return <Dot color="var(--gray-400)" text="Switched off · no key" />;
  if (!info.lastUsedAt) return <Dot color="var(--accent-strong)" text="Not connected yet · paste the key in HMX" />;
  const live = Date.now() - new Date(info.lastUsedAt).getTime() < LIVE_WINDOW_MS;
  return live
    ? <Dot color="var(--success)" text={`Connected · last order check ${ago(info.lastUsedAt)}`} />
    : <Dot color="var(--danger)" text={`Not checking now · last order check ${ago(info.lastUsedAt)}`} />;
}

const Dot = ({ color, text }) => (
  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 14, fontWeight: 600, color: 'var(--gray-700)' }}>
    <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: '50%', background: color, flex: 'none' }} />
    {text}
  </span>
);

const Step = ({ n, children }) => (
  <li style={{ display: 'flex', gap: 12, alignItems: 'flex-start', marginBottom: 12 }}>
    <span style={{ flex: 'none', width: 26, height: 26, borderRadius: '50%', background: 'var(--brand-light)', color: 'var(--brand-dark)', fontWeight: 700, fontSize: 13, display: 'grid', placeItems: 'center' }}>{n}</span>
    <span style={{ fontSize: 14, color: 'var(--gray-700)', lineHeight: 1.5, paddingTop: 3 }}>{children}</span>
  </li>
);

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    // Older WebViews: fall back to a hidden textarea.
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (__) { return false; }
  }
}

const HMXIntegration = () => {
  const [loading, setLoading] = useState(true);
  const [state, setState] = useState({ ready: true, key: null, demoUrl: null });
  const [freshKey, setFreshKey] = useState('');   // shown once, right after it is made
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(null);   // 'regen' | 'off' | null
  const [, tick] = useState(0);

  const load = () => api.get('/hotel/integrations/hmx')
    .then(({ data }) => setState(data.data || { ready: true, key: null, demoUrl: null }))
    .catch((e) => { if (e.response?.status !== 402) toast.error('Could not load the HMX integration'); })
    .finally(() => setLoading(false));

  useEffect(() => { load(); }, []);
  // Keep "… seconds ago" moving and pick up the first connection from HMX.
  useEffect(() => {
    const t1 = setInterval(() => tick(n => n + 1), 15000);
    const t2 = setInterval(() => { if (!document.hidden) load(); }, 60000);
    return () => { clearInterval(t1); clearInterval(t2); };
  }, []);

  const makeKey = async () => {
    setBusy(true);
    try {
      const { data } = await api.post('/hotel/integrations/hmx/key');
      setFreshKey(data.data.key);
      setState(s => ({ ...s, key: data.data.info }));
      toast.success(state.key ? 'New key made. The old key no longer works.' : 'Key made. Copy it now.');
    } catch (e) {
      toast.error(e.response?.data?.message || 'Could not make a key');
    } finally { setBusy(false); }
  };

  const switchOff = async () => {
    setBusy(true);
    try {
      await api.delete('/hotel/integrations/hmx/key');
      setFreshKey('');
      setState(s => ({ ...s, key: null }));
      toast.success('Switched off. HMX no longer receives your orders.');
    } catch (e) {
      toast.error(e.response?.data?.message || 'Could not switch off');
    } finally { setBusy(false); }
  };

  const copy = async () => {
    if (await copyText(freshKey)) toast.success('Key copied');
    else toast.error('Could not copy. Select the key and copy it by hand.');
  };

  if (loading) return <PageSkeleton />;

  const info = state.key;

  return (
    <div>
      <PageHeader
        title="HMX integration"
        subtitle="Send your room QR food orders straight to the guest's room bill in HMX."
      />

      {!state.ready && (
        <Card style={{ marginBottom: 20, background: 'var(--accent-light)' }}>
          <div style={{ padding: 4, fontSize: 14, color: 'var(--gray-700)' }}>
            This page is being set up for your account. Please check back shortly.
          </div>
        </Card>
      )}

      <Card style={{ marginBottom: 20 }}>
        <CardHeader title="🔗 Your HMX key" />
        <div style={{ marginBottom: 14 }}><StatusLine info={info} /></div>

        {freshKey ? (
          <div>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--danger)', marginBottom: 8 }}>
              Copy this key now. For your safety it is shown only once.
            </div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'stretch' }}>
              <code
                style={{ flex: '1 1 320px', padding: '12px 14px', borderRadius: 8, border: '1.5px dashed var(--brand)', background: 'var(--brand-light)', fontFamily: 'var(--font-mono)', fontSize: 14, wordBreak: 'break-all', userSelect: 'all', color: 'var(--gray-800)' }}
              >{freshKey}</code>
              <Btn onClick={copy}>📋 Copy key</Btn>
            </div>
          </div>
        ) : info ? (
          <div style={{ fontSize: 14, color: 'var(--gray-700)' }}>
            Key ending in <code style={{ fontFamily: 'var(--font-mono)', fontWeight: 700 }}>••••{info.last4 || '????'}</code>
            <span style={{ color: 'var(--gray-400)' }}> · made {dateOf(info.createdAt)}</span>
            <div style={{ fontSize: 12, color: 'var(--gray-400)', marginTop: 6 }}>
              Lost the key? Make a new one. The old one stops working at once, so paste the new key in HMX straight away.
            </div>
          </div>
        ) : (
          <div style={{ fontSize: 14, color: 'var(--gray-600)' }}>
            No key yet. Make one to connect StayXPulse to HMX.
          </div>
        )}

        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 18 }}>
          {info
            ? <>
                <Btn variant="outline" onClick={() => setConfirm('regen')} loading={busy} disabled={!state.ready}>🔄 Make a new key</Btn>
                <Btn variant="danger" onClick={() => setConfirm('off')} loading={busy} disabled={!state.ready}>Switch off</Btn>
              </>
            : <Btn onClick={makeKey} loading={busy} disabled={!state.ready}>🔑 Generate key</Btn>}
        </div>
      </Card>

      <Card style={{ marginBottom: 20 }}>
        <CardHeader title="How to connect" />
        <ol style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          <Step n={1}>Generate the key above and press <strong>Copy key</strong>.</Step>
          <Step n={2}>In HMX, open <strong>{HMX_SETTINGS}</strong>.</Step>
          <Step n={3}>Paste the key and press <strong>Test connection</strong>. HMX shows your hotel name and checks that your room numbers match. Then switch the link on and press <strong>Save</strong>.</Step>
        </ol>
        <div style={{ fontSize: 13, color: 'var(--gray-500)', lineHeight: 1.6, borderTop: '1px solid var(--border)', paddingTop: 12, marginTop: 4 }}>
          <div>• Each room order goes onto the bill of the guest checked in to that room. Room numbers must be the same in both.</div>
          <div>• HMX uses your StayXPulse menu as its restaurant menu. Keep editing the menu here.</div>
          <div>• Orders placed before you switch the link on are not sent, so earlier stays are never billed twice.</div>
          <div>• Cancelled orders come off the room bill in HMX.</div>
        </div>
      </Card>

      {state.demoUrl && (
        <Card style={{ background: 'var(--accent-light)' }}>
          <div style={{ display: 'flex', gap: 16, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--gray-800)' }}>Not on HMX?</div>
              <div style={{ fontSize: 14, color: 'var(--gray-600)', marginTop: 2 }}>See a demo and make everything seamless: bookings, check-in, room bills and your restaurant in one place.</div>
            </div>
            <a className="btn btn-brand" href={state.demoUrl} target="_blank" rel="noreferrer">See the HMX demo</a>
          </div>
        </Card>
      )}

      <ConfirmDialog
        open={confirm === 'regen'}
        onClose={() => setConfirm(null)}
        onConfirm={makeKey}
        title="Make a new key?"
        message="The current key stops working at once. HMX stops receiving orders until you paste the new key there."
      />
      <ConfirmDialog
        open={confirm === 'off'}
        onClose={() => setConfirm(null)}
        onConfirm={switchOff}
        danger
        title="Switch off the HMX link?"
        message="The key stops working at once and HMX no longer receives your room orders. You can make a new key any time."
      />
    </div>
  );
};

export default HMXIntegration;
