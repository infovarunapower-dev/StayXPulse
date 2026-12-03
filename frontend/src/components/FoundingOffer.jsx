import React, { useEffect, useState } from 'react';
import api from '../utils/api';

// Founding-hotel offer, done-for-you setup, one-time trial extension.
// Everything here renders NOTHING unless the backend says the offer is on
// (FOUNDING_OFFER_ENABLED=true → GET /payments/offer returns enabled:true).

export const fmtINR = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;

// null until loaded, and stays null when the offer is off or the call fails.
export const useFoundingOffer = () => {
  const [offer, setOffer] = useState(null);
  const load = () => api.get('/payments/offer')
    .then(r => setOffer(r.data?.data?.enabled ? r.data.data : null))
    .catch(() => setOffer(null));
  useEffect(() => { load(); }, []);
  return [offer, load];
};

const pill = (bg, fg) => ({
  display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderRadius: 999,
  fontSize: 12, fontWeight: 700, background: bg, color: fg, marginRight: 8, marginBottom: 6,
});

const SETUP_LABEL = { requested: 'Setup requested', in_progress: 'Setup in progress', done: 'Setup done' };

// Badges for the hotel dashboard and the upgrade page.
export const FoundingBadges = ({ offer }) => {
  if (!offer) return null;
  const items = [];
  if (offer.founding) items.push(<span key="f" style={pill('#FEF3C7', '#92400E')}>🏅 Founding hotel</span>);
  if (offer.setupIncluded) items.push(<span key="s" style={pill('#DCFCE7', '#166534')}>✓ Free setup included</span>);
  if (offer.setupStatus) items.push(<span key="st" style={pill('#E0E7FF', '#3730A3')}>{SETUP_LABEL[offer.setupStatus] || 'Setup requested'}</span>);
  if (!items.length) return null;
  return <div style={{ margin: '0 0 14px' }}>{items}</div>;
};

// Offer banner + counter on the upgrade page.
export const FoundingBanner = ({ offer }) => {
  if (!offer) return null;
  if (offer.founding) {
    return (
      <div className="current-banner" style={{ background: '#FFFBEB', borderColor: '#F59E0B' }}>
        <span>🏅</span>
        <div>
          You are a <strong>founding hotel</strong>. Your yearly price of <strong>{fmtINR(offer.founding.lockedPrice)}</strong> stays
          locked when you renew the same plan yearly while you stay subscribed. Plans never renew automatically.
        </div>
      </div>
    );
  }
  if (!(offer.slotsLeft > 0)) return null;
  return (
    <div className="current-banner" style={{ background: '#FFFBEB', borderColor: '#F59E0B' }}>
      <span>🏅</span>
      <div>
        <strong>Founding offer:</strong> the first {offer.limit} hotels that pay yearly keep their yearly price locked while they stay
        subscribed, get free setup (worth {fmtINR(offer.setupPrice)}) and a 30-day full refund.{' '}
        <strong>{offer.slotsLeft} of {offer.limit} founding slots left.</strong>
      </div>
    </div>
  );
};
