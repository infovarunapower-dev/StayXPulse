import { useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import api from '../utils/api';
import { orderPlace, isRestoOrder } from '../utils/orderPlace';
import { playOrderChime, playServiceChime, playWakeAlarm, unlockAudio } from '../utils/chime';

const POLL_MS = 5000;

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;

const notify = (title, body) => {
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.hidden) {
    try { new Notification(title, { body, tag: 'sxp-alert' }); } catch {}
  }
};

// Watches for new pending food orders and service requests while the admin
// app is open (any page): plays a chime, shows a toast, and fires a desktop
// notification when the tab is in the background. Seeds silently on first
// load so existing pending items don't false-alarm. Polls status=pending
// without a date filter — the server clock is UTC, so a "today" filter
// would miss late-night IST orders.
export default function useNewOrderAlert(enabled) {
  const seenOrders   = useRef(null); // null = not seeded yet
  const seenRequests = useRef(null);
  const remindedWake = useRef(new Set()); // wake-up request ids already reminded

  useEffect(() => {
    if (!enabled) return;

    const unlock = () => {
      unlockAudio();
      if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
        Notification.requestPermission().catch(() => {});
      }
    };
    window.addEventListener('pointerdown', unlock, { once: true });

    let cancelled = false;
    let stopped = false; // set on auth/subscription failure so we don't poll a locked account forever

    async function tick() {
      if (cancelled || stopped) return;
      try {
        const [ordRes, reqRes] = await Promise.all([
          api.get('/hotel/food-orders',      { params: { status: 'pending', limit: 20 } }),
          api.get('/hotel/service-requests', { params: { status: 'pending', limit: 50 } }),
        ]);
        if (cancelled) return;
        const orders   = ordRes.data?.data || [];
        const requests = reqRes.data?.data || [];

        // Wake-up reminders: alert staff from ~10 minutes BEFORE the requested
        // time until 30 minutes AFTER (so a dashboard opened late still catches
        // a due/overdue call), once each. Runs every tick, independent of the
        // "new item" seeding below. Requires the dashboard to be open.
        const now = Date.now();
        requests.forEach((r) => {
          if (r.type !== 'Wake-up Call' || !r.scheduled_for || remindedWake.current.has(r.id)) return;
          const when = new Date(r.scheduled_for).getTime();
          if (isNaN(when)) return;
          if (now >= when - 10 * 60000 && now <= when + 30 * 60000) {
            remindedWake.current.add(r.id);
            const at = new Date(when).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
            const overdue = now > when + 60000;
            const label = overdue
              ? `Wake-up call OVERDUE — Room ${r.room_number} was due at ${at}`
              : `Wake-up call due soon — Room ${r.room_number} at ${at}`;
            playWakeAlarm();
            toast(label, {
              icon: '⏰',
              duration: 60000, // stays a full minute so it isn't missed
              style: { border: '2px solid #F59E0B', fontWeight: 700, background: '#FFFBEB', color: '#92400E' },
            });
            notify('StayXPulse — wake-up call', label);
          }
        });

        if (seenOrders.current === null) {
          seenOrders.current   = new Set(orders.map((o) => o.id));
          seenRequests.current = new Set(requests.map((r) => r.id));
          return;
        }

        const freshOrders = orders.filter((o) => !seenOrders.current.has(o.id));
        freshOrders.forEach((o) => seenOrders.current.add(o.id));
        const freshReqs = requests.filter((r) => !seenRequests.current.has(r.id));
        freshReqs.forEach((r) => seenRequests.current.add(r.id));

        if (freshOrders.length) {
          const first = freshOrders[0];
          const total = freshOrders.reduce((s, o) => s + (Number(o.total_amount) || 0), 0);
          const label = freshOrders.length === 1
            ? (isRestoOrder(first)
                ? `New Resto order — ${orderPlace(first).replace(/^Resto · /, '')} • ${inr(first.total_amount)}`
                : `New food order — Room ${first.room_number} • ${inr(first.total_amount)}`)
            : `${freshOrders.length} new food orders${freshOrders.some(isRestoOrder) ? ` (${freshOrders.filter(isRestoOrder).length} Resto)` : ''} • ${inr(total)}`;
          playOrderChime();
          const oneResto = freshOrders.length === 1 && isRestoOrder(first);
          toast(label, { icon: oneResto ? '🍴' : '🍽', duration: 8000 });
          notify(oneResto ? 'StayXPulse — new Resto order' : 'StayXPulse — new food order', label);
        }

        if (freshReqs.length) {
          const first = freshReqs[0];
          const label = freshReqs.length === 1
            ? `Service request — Room ${first.room_number}: ${first.type}`
            : `${freshReqs.length} new service requests`;
          playServiceChime();
          toast(label, { icon: '🛎', duration: 8000 });
          notify('StayXPulse — service request', label);
        }
      } catch (e) {
        const status = e?.response?.status;
        // Auth/subscription stop: halt for good AND stop the interval (it used to
        // keep firing a no-op tick every few seconds until unmount).
        if (status === 401 || status === 402 || status === 403) { stopped = true; clearInterval(id); }
        /* other errors are transient: stay silent, try again next tick */
      }
    }

    const id = setInterval(tick, POLL_MS);
    tick();
    return () => {
      cancelled = true;
      clearInterval(id);
      window.removeEventListener('pointerdown', unlock);
    };
  }, [enabled]);
}
