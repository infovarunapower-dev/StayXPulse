const express  = require('express');
const router   = express.Router();
const crypto   = require('crypto');

const { protect, authorize } = require('../middleware/auth');
const supabase = require('../utils/supabase');
const { generateInvoicePDF } = require('../utils/invoice');
const easebuzz = require('../utils/easebuzz');
const { activateSubscription, CYCLE_DAYS } = require('../utils/activateSubscription');
const CLIENT_URL = require('../utils/clientUrl');
const founding = require('../utils/founding');

const HA = [protect, authorize('hoteladmin')];

const CYCLE_DISCOUNT = { monthly: 0, quarterly: 10, yearly: 20 };

// Amount the customer actually pays, derived from the DB price — never from
// anything the client sends.
const amountFor = (price, cycle) => ({
  monthly:   price,
  quarterly: Math.round(price * 3  * 0.90),
  yearly:    Math.round(price * 12 * 0.80),
}[cycle]);

// ── GET all plans with computed pricing ───────────────────────────────────────
router.get('/plans', async (req, res) => {
  try {
    const { data: plans, error } = await supabase.from('plans').select('*').eq('is_active', true).order('price', { ascending: true });
    if (error) throw error;

    const withPricing = (plans || []).map(p => ({
      ...p,
      pricing: {
        monthly:   { amount: amountFor(p.price, 'monthly'),   discount: 0,  days: 30,  label: 'per month' },
        quarterly: { amount: amountFor(p.price, 'quarterly'), discount: 10, days: 90,  label: 'per 3 months' },
        yearly:    { amount: amountFor(p.price, 'yearly'),    discount: 20, days: 365, label: 'per year' },
      },
    }));

    res.json({
      success: true,
      data: withPricing,
      gateway: 'easebuzz',
      gatewayEnv: easebuzz.ENV,
      configured: easebuzz.isConfigured(),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── Founding offer / setup / trial-extension config for the hotel UI ─────────
// FOUNDING_OFFER_ENABLED off → { enabled:false } with no DB call, and the
// frontend renders nothing new. On → counter, badge, setup status. It is also
// the "safe idempotent check" for the one-time trial extension (the
// room/menu create hooks are the main trigger).
router.get('/offer', HA, async (req, res) => {
  try {
    if (!founding.enabled()) return res.json({ success: true, data: { enabled: false } });
    const hotelId = req.user.hotel?.id || req.user.hotel;
    const trial = await founding.maybeExtendTrial(hotelId);
    const data = await founding.offerFor(hotelId);
    res.json({ success: true, data: { ...data, trialJustExtended: !!trial.extended } });
  } catch (err) {
    res.json({ success: true, data: { enabled: false } });
  }
});

// ── INITIATE payment ─────────────────────────────────────────────────────────
// Creates our own order row, asks Easebuzz for an access_key, and hands the
// browser a URL to redirect to. The customer pays on Easebuzz's page and is
// posted back to /easebuzz/callback below.
router.post('/initiate', HA, async (req, res) => {
  if (!easebuzz.isConfigured()) {
    return res.status(503).json({ success: false, message: 'Payments are not configured yet. Please contact support.' });
  }
  try {
    const { planId, cycle, termsAccepted, billing = {} } = req.body;
    // 'setup' (one-time done-for-you setup) only exists with FOUNDING_OFFER_ENABLED;
    // flag off → always 'plan', so the checks below are exactly the old ones.
    const product = founding.productOf(req.body);
    if (product === 'plan' && (!planId || !cycle || !CYCLE_DAYS[cycle])) {
      return res.status(400).json({ success: false, message: 'planId and cycle (monthly/quarterly/yearly) are required.' });
    }
    // Consent is recorded as checkout evidence on the Order Record, so it must
    // actually be given before we mint a payment link.
    if (termsAccepted !== true) {
      return res.status(400).json({ success: false, message: 'Please accept the Terms & Privacy Policy to continue.' });
    }

    // Billing details captured on the checkout form. Trim, cap, and require the
    // fields we need for a valid tax invoice and a gateway hand-off.
    const s = (v, max = 120) => String(v == null ? '' : v).trim().slice(0, max);
    const bill = {
      name:     s([billing.firstName, billing.lastName].filter(Boolean).join(' ') || billing.name),
      company:  s(billing.company),
      email:    s(billing.email),
      phone:    s(billing.phone, 20),
      country:  s(billing.country) || 'India',
      address1: s(billing.address1 || billing.address, 200),
      address2: s(billing.address2, 200),
      city:     s(billing.city),
      state:    s(billing.state),
      pincode:  s(billing.pincode, 12),
      notes:    s(billing.notes, 500),
    };
    const billPhone = bill.phone.replace(/\D/g, '').slice(-10);
    const missing = [];
    if (!bill.name)                          missing.push('name');
    if (!bill.address1)                      missing.push('street address');
    if (!bill.city)                          missing.push('town / city');
    if (!bill.state)                         missing.push('state');
    if (!/^\d{6}$/.test(bill.pincode))       missing.push('a valid 6-digit PIN code');
    if (billPhone.length !== 10)             missing.push('a valid 10-digit phone');
    if (!/^\S+@\S+\.\S+$/.test(bill.email))  missing.push('a valid email');
    if (missing.length) {
      return res.status(400).json({ success: false, message: `Please provide ${missing.join(', ')} in the billing details.` });
    }

    const hotelId = req.user.hotel?.id || req.user.hotel;
    const { data: hotel, error: hErr } = await supabase.from('hotels').select('*').eq('id', hotelId).single();
    if (hErr || !hotel) return res.status(404).json({ success: false, message: 'Hotel not found.' });

    let plan, amount, orderCycle = cycle, extras = {};
    if (product === 'setup') {
      // One-time ₹1,999 (GST-inclusive, like plan prices). Same SXP txnid
      // prefix, so the webhook dispatcher routes it like any SXP payment; the
      // order row's `product` marker tells activation what was bought.
      const setupRow = await founding.setupForHotel(hotel.id);
      if (!setupRow) return res.status(503).json({ success: false, message: 'Setup purchase is not available yet. Please contact support.' });
      if (!founding.canBuySetup(setupRow)) {
        return res.status(409).json({ success: false, message: 'Setup is already included or requested for your hotel.' });
      }
      const pid = await founding.setupPlanId(hotel);
      if (!pid) return res.status(503).json({ success: false, message: 'Setup purchase is not available yet. Please contact support.' });
      plan = { id: pid, name: 'Done-for-you setup' };
      amount = founding.SETUP_PRICE;
      orderCycle = 'monthly';          // payment_orders.cycle is NOT NULL + CHECKed; ignored for setup
      extras = { product: 'setup', founding_eligible: false };
    } else {
      const { data: planRow, error: pErr } = await supabase.from('plans').select('*').eq('id', planId).eq('is_active', true).single();
      if (pErr || !planRow) return res.status(404).json({ success: false, message: 'Plan not found.' });
      plan = planRow;

      amount = amountFor(plan.price, cycle);
      if (!Number.isFinite(amount) || amount < 1) {
        return res.status(400).json({ success: false, message: 'This plan has no price set. Please contact support.' });
      }
      // Founding hotels renewing the same plan yearly while still subscribed pay
      // their locked price (flag off → unchanged amount, no DB call).
      amount = await founding.yearlyAmountFor({ hotel, planId: plan.id, cycle, normalAmount: amount });
      extras = founding.planOrderExtras(cycle);   // flag off → {}
    }
    // Easebuzz rejects a txnid it has seen before, so make it unique per attempt
    // rather than per order — a customer who abandons checkout must be able to
    // retry.
    const txnid = `SXP${Date.now()}${crypto.randomBytes(3).toString('hex')}`.slice(0, 30);

    // Checkout evidence for the dispute-defence Order Record. trust proxy is set
    // in server.js, so req.ip is the real client, not Vercel's edge.
    const nowIso = new Date().toISOString();
    const customerIp = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || null;
    const userAgent  = String(req.headers['user-agent'] || '').slice(0, 400) || null;
    const POLICY_VERSION = process.env.POLICY_VERSION || nowIso.slice(0, 10);

    const baseOrder = {
      hotel_id: hotel.id, plan_id: plan.id, cycle: orderCycle,
      amount, txnid, gateway: 'easebuzz', status: 'created',
      customer_ip: customerIp, user_agent: userAgent,
      terms_accepted: true, terms_accepted_at: nowIso, policy_version: POLICY_VERSION,
      initiated_at: nowIso,
    };
    const billingCols = {
      billing_name: bill.name, billing_company: bill.company || null,
      billing_email: bill.email, billing_phone: billPhone,
      billing_country: bill.country, billing_address1: bill.address1,
      billing_address2: bill.address2 || null, billing_city: bill.city,
      billing_state: bill.state, billing_pincode: bill.pincode,
      order_notes: bill.notes || null,
    };
    // Store billing on the order. If migration 014 hasn't been run yet the
    // billing_* columns won't exist — rather than break checkout, fall back to
    // the base order (billing still reaches the gateway either way).
    let { error: oErr } = await supabase.from('payment_orders').insert({ ...baseOrder, ...extras, ...billingCols });
    // Founding columns (migration 030) missing: a setup order cannot be taken
    // without its marker; a plan order is stored exactly as before.
    if (oErr && Object.keys(extras).length && founding.missingSchema(oErr)) {
      if (product === 'setup') return res.status(503).json({ success: false, message: 'Setup purchase is not available yet. Please contact support.' });
      console.warn('payment_orders founding columns missing — run migration 030. Storing the order without them.');
      ({ error: oErr } = await supabase.from('payment_orders').insert({ ...baseOrder, ...billingCols }));
    }
    if (oErr && /column|schema cache|billing_/i.test(oErr.message || '')) {
      console.warn('payment_orders billing columns missing — run migration 014. Storing base order only.');
      ({ error: oErr } = await supabase.from('payment_orders').insert(product === 'setup' ? { ...baseOrder, ...extras } : baseOrder));
    }
    if (oErr) throw oErr;

    // Easebuzz posts the result to these; both point at the same handler, which
    // branches on `status`.
    const callbackUrl = `${process.env.API_PUBLIC_URL || CLIENT_URL}/api/payments/easebuzz/callback`;

    // Easebuzz validates these strictly and rejects the whole request with a
    // generic "Parameter validation failed" if any of them carries punctuation
    // or the wrong length — so normalise before sending, and fail with a useful
    // message rather than handing the gateway something it will refuse.
    const clean = (str, max) => String(str || '').replace(/[^a-zA-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

    // The billing form already validated phone (10 digits) and email above, so
    // hand the gateway the payer's own contact details rather than the hotel's.
    const { paymentUrl } = await easebuzz.initiatePayment({
      txnid,
      amount,
      productinfo: (product === 'setup' ? 'StayXPulse Done for you setup' : clean(`StayXPulse ${plan.name} ${cycle}`, 100)) || 'StayXPulse Subscription',
      firstname: clean(bill.name, 60) || clean(hotel.hotel_name, 60) || 'Hotel',
      email: bill.email,
      phone: billPhone,
      surl: callbackUrl,
      furl: callbackUrl,
      // Deliberately no udf fields: they are part of BOTH hash sequences, so if
      // the gateway ever trims or re-encodes one, the reverse hash silently
      // stops matching and every payment looks tampered. txnid already links
      // the callback back to our order.
    });

    res.json({ success: true, data: product === 'setup'
      ? { paymentUrl, txnid, amount, planName: plan.name, product }
      : { paymentUrl, txnid, amount, planName: plan.name, cycle } });
  } catch (err) {
    console.error('Easebuzz initiate error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── EASEBUZZ CALLBACK (surl / furl) ──────────────────────────────────────────
// Public by design: Easebuzz POSTs here from the customer's browser, so there
// is no JWT. Authenticity comes from the reverse hash — nothing in the payload
// is trusted until that verifies.
const handleEasebuzzResult = async (payload, source) => {
  const txnid = payload?.txnid;
  if (!txnid) return { ok: false, reason: 'no_txnid' };

  const hashOk = easebuzz.verifyResponse(payload);
  const postedStatus = String(payload.status || '').toLowerCase();

  // Trust the browser POST only when its hash verifies. When it does not — which
  // is what happens if our reverse-hash sequence does not exactly match this
  // merchant account — do NOT reject the payment. Ask Easebuzz's server directly
  // whether it succeeded. That check depends only on our salt and the txnid, not
  // on the posted payload, so a hash-format mismatch can never lose a real
  // payment.
  if (hashOk && postedStatus === 'success') {
    return activateSubscription({ txnid, gatewayPaymentId: payload.easepayid, gateway: 'easebuzz', source });
  }

  // Either the hash didn't verify, or it says non-success — confirm server-side.
  let verified = null;
  try {
    const info = await easebuzz.retrieveTransaction(txnid);
    const tx = Array.isArray(info?.msg) ? info.msg[0] : info?.msg;
    if (tx) verified = { status: String(tx.status || '').toLowerCase(), easepayid: tx.easepayid, amount: tx.amount };
    console.log(`Easebuzz ${source} server-verify [${txnid}]: hashOk=${hashOk} posted=${postedStatus} confirmed=${verified?.status}`);
  } catch (e) {
    console.error(`Easebuzz ${source} retrieve failed [${txnid}]:`, e.message);
  }

  if (verified?.status === 'success') {
    // Amount integrity: the gateway must have captured exactly what our order
    // asked for. The hash path proves this cryptographically (amount is in the
    // signed payload); on this server-verify path we check it explicitly.
    const { data: ord } = await supabase.from('payment_orders').select('amount').eq('txnid', txnid).maybeSingle();
    if (ord && verified.amount != null && Number(verified.amount).toFixed(2) !== Number(ord.amount).toFixed(2)) {
      console.error(`Easebuzz ${source} AMOUNT MISMATCH [${txnid}]: gateway=${verified.amount} order=${ord.amount} — not activating`);
      return { ok: false, reason: 'amount_mismatch' };
    }
    return activateSubscription({ txnid, gatewayPaymentId: verified.easepayid || payload.easepayid, gateway: 'easebuzz', source: `${source}+verify` });
  }

  // Genuinely not paid.
  const finalStatus = verified?.status || postedStatus || 'failed';
  if (finalStatus !== 'success') {
    await supabase.from('payment_orders')
      .update({ status: 'failed', gateway_payment_id: payload.easepayid || null })
      .eq('txnid', txnid).eq('status', 'created');

    // Sunver Growth Engine: tell the engine a payment attempt failed, so its
    // agent can nudge the hotel to try again. Idempotent per txnid (the callback
    // and the webhook both reach here). Error-safe; no-ops until configured.
    try {
      const sge = require('../utils/sge');
      const { data: ord } = await supabase.from('payment_orders')
        .select('hotel_id, hotels(hotel_name, email, phone, sge_aid, attribution)')
        .eq('txnid', txnid).maybeSingle();
      const h = ord && ord.hotels;
      if (h) {
        await sge.enqueue('payment_failed', `txn-${txnid}`, {
          account_id: ord.hotel_id,
          ...sge.partyOf(h),
          reason: finalStatus,
          occurred_at: new Date().toISOString(),
          ...sge.attributionOf(h),
        });
      }
    } catch (_) { /* never affect the payment result */ }
  }
  return { ok: false, reason: hashOk ? finalStatus : 'unverified', failed: true };
};

router.post('/easebuzz/callback', async (req, res) => {
  let outcome = 'failed';
  try {
    const result = await handleEasebuzzResult(req.body, 'callback');
    if (result.ok) outcome = 'success';
    else if (result.reason === 'unverified') outcome = 'pending';   // paid at gateway but we couldn't confirm
  } catch (err) {
    console.error('Easebuzz callback error:', err.message);
  }
  // 303 so the browser follows with GET — this arrived as a form POST.
  res.redirect(303, `${CLIENT_URL}/hotel/subscription?payment=${outcome}`);
});

// ── EASEBUZZ WEBHOOK ─────────────────────────────────────────────────────────
// Server-to-server backstop. Without it, a customer who closes the tab after
// paying would be charged with nothing activated, because the callback above
// only fires if their browser makes it back.
router.post('/easebuzz/webhook', async (req, res) => {
  try {
    const result = await handleEasebuzzResult(req.body, 'webhook');
    // Always 200 — the handler already confirmed server-side, so retries add
    // nothing, and a non-2xx just makes Easebuzz hammer us for hours.
    res.json({ success: true, handled: result.ok, already: !!result.already });
  } catch (err) {
    console.error('Easebuzz webhook error:', err.message);
    res.status(500).json({ success: false });
  }
});

// ── RECONCILE a pending payment ──────────────────────────────────────────────
// If the browser never came back and the webhook never fired, the hotel can ask
// us to check with Easebuzz directly rather than paying twice.
router.post('/reconcile', HA, async (req, res) => {
  try {
    const hotelId = req.user.hotel?.id || req.user.hotel;
    let { txnid } = req.body;

    // With no txnid, check this hotel's most recent unfinished attempt — that is
    // what a customer means by "I paid but nothing happened".
    if (!txnid) {
      const { data: pending } = await supabase.from('payment_orders')
        .select('txnid').eq('hotel_id', hotelId).eq('status', 'created')
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (!pending) return res.json({ success: true, activated: false, status: 'no_pending_payment' });
      txnid = pending.txnid;
    }

    const { data: order } = await supabase.from('payment_orders').select('*').eq('txnid', txnid).single();
    if (!order || order.hotel_id !== hotelId) return res.status(404).json({ success: false, message: 'Order not found.' });

    const info = await easebuzz.retrieveTransaction(txnid);
    const tx = Array.isArray(info?.msg) ? info.msg[0] : info?.msg;
    const status = String(tx?.status || '').toLowerCase();

    if (status !== 'success') {
      return res.json({ success: true, activated: false, status: status || 'unknown' });
    }

    const result = await activateSubscription({
      txnid, gatewayPaymentId: tx.easepayid, gateway: 'easebuzz', source: 'reconcile',
    });
    res.json({ success: true, activated: !!result.ok, already: !!result.already, invoiceNumber: result.invoiceNumber });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── DOWNLOAD invoice PDF ──────────────────────────────────────────────────────
router.get('/invoice/:paymentId', HA, async (req, res) => {
  try {
    const { data: payment, error } = await supabase
      .from('payments')
      .select('*, hotels(*), plans(*)')
      .eq('payment_id', req.params.paymentId)
      .single();

    if (error || !payment) return res.status(404).json({ success: false, message: 'Invoice not found.' });

    const hotelId = req.user.hotel?.id || req.user.hotel;
    if (payment.hotel_id !== hotelId) {
      return res.status(403).json({ success: false, message: 'Not authorised.' });
    }

    const hotel = payment.hotels;
    const plan  = payment.plans;

    // Derive the cycle from the period actually sold — it used to be hardcoded
    // 'monthly', so a yearly invoice claimed "Monthly / 30 days" next to dates
    // spanning a year.
    const days  = (payment.valid_from && payment.valid_to)
      ? Math.round((new Date(payment.valid_to) - new Date(payment.valid_from)) / 86400000) : 30;
    const cycle = days >= 365 ? 'yearly' : days >= 90 ? 'quarterly' : 'monthly';

    const pdfBuffer = await generateInvoicePDF({
      invoice: payment.invoice_number,
      hotel: { hotelName: hotel.hotel_name, email: hotel.email, address: hotel.address, gstNumber: hotel.gst_number },
      plan, cycle, amount: payment.amount,
      validFrom: payment.valid_from, validTo: payment.valid_to, paymentId: payment.payment_id,
      // payments.product only exists after migration 030; undefined → plan line as before
      item: payment.product === 'setup' ? founding.SETUP_ITEM : undefined,
    });

    res.set({
      'Content-Type':        'application/pdf',
      'Content-Disposition': `attachment; filename="Invoice_${payment.invoice_number}.pdf"`,
      'Content-Length':      pdfBuffer.length,
    });
    res.end(pdfBuffer);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ── GET hotel's own payment history ──────────────────────────────────────────
router.get('/my-payments', HA, async (req, res) => {
  try {
    const hotelId = req.user.hotel?.id || req.user.hotel;
    // No plans(name) embed — a relationship-resolution failure would 500 the
    // whole history. Resolve plan names with a plain lookup instead.
    const { data: payments, error } = await supabase
      .from('payments')
      .select('id, amount, payment_id, invoice_number, valid_from, valid_to, paid_at, plan_id, gateway')
      .eq('hotel_id', hotelId)
      .order('paid_at', { ascending: false });
    if (error) throw error;

    const planIds = [...new Set((payments || []).map(p => p.plan_id).filter(Boolean))];
    let planMap = {};
    if (planIds.length) {
      const { data: plans } = await supabase.from('plans').select('id, name').in('id', planIds);
      planMap = Object.fromEntries((plans || []).map(p => [p.id, p.name]));
    }
    const out = (payments || []).map(p => ({ ...p, plans: { name: planMap[p.plan_id] || 'Plan' } }));

    res.json({ success: true, data: out });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
