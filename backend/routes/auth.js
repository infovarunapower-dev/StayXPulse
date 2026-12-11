const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { logoUpload, uploadHotelLogo } = require('../utils/logoUpload');
const { isValidGstin } = require('../utils/gst');
const supabase = require('../utils/supabase');

// Free-trial length for NEW signups (owner 2026-12-03: 7 days, was 14). Existing
// hotels keep the trial_end_date stored on their row at signup; nothing here
// recomputes it.
const TRIAL_DAYS = 7;

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ success: false, message: 'Email and password are required.' });

    const cleanEmail = email.toLowerCase().trim();
    const { data: users, error } = await supabase.from('users').select('*').eq('email', cleanEmail);
    if (error) return res.status(500).json({ success: false, message: 'Database error: ' + error.message });
    if (!users || users.length === 0) return res.status(401).json({ success: false, message: 'Invalid email or password.' });

    const user = users[0];
    if (!user.is_active) return res.status(403).json({ success: false, message: 'Account is disabled.' });

    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) return res.status(401).json({ success: false, message: 'Invalid email or password.' });

    // Record last login (best-effort) — powers the Super Admin "recently active
    // hotels" list. Must not break login if it fails.
    try { await supabase.from('users').update({ last_login: new Date().toISOString() }).eq('id', user.id); } catch (_) {}

    // 7 days was far too short — it logged users out weekly. Honour "remember me"
    // (used by the native app, which stays signed in) with a long-lived token.
    const token = jwt.sign({ id: user.id }, process.env.JWT_SECRET, { expiresIn: req.body.rememberMe ? '90d' : '30d' });

    let hotel = null;
    if (user.hotel_id) {
      const { data } = await supabase.from('hotels').select('*').eq('id', user.hotel_id).single();
      hotel = data;
    }

    res.json({
      success: true, token,
      user: {
        id: user.id, name: user.name, email: user.email, role: user.role,
        hotel: hotel ? {
          id: hotel.id, hotelName: hotel.hotel_name, logoUrl: hotel.logo_url,
          subscriptionStatus: hotel.subscription_status,
          trialEndDate: hotel.trial_end_date, planValidTo: hotel.plan_valid_to,
          hmxOwnsFoodStatus: hotel.hmx_owns_food_status === true,
        } : null,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Server error: ' + err.message });
  }
});

// POST /api/auth/register
// The logo is optional, so a rejected file (too large, HEIC from an iPhone,
// wrong type) must not stop a hotel signing up. Swallow multer's error and
// carry on without a logo; they can add one later from Hotel Profile.
const optionalLogo = (req, res, next) => {
  logoUpload.single('logo')(req, res, (err) => {
    if (err) {
      req.logoRejected = err.message || 'Logo could not be accepted';
      console.warn('Register: logo rejected —', req.logoRejected);
    }
    next();
  });
};

router.post('/register', optionalLogo, async (req, res) => {
  try {
    const { hotelName, phone, email, address, gstNumber, intent, utm } = req.body;
    const isBuy = intent === 'buy';   // direct-purchase: no free trial
    // Marketing attribution captured from the landing/register URL (may be absent).
    const u = (k) => (utm && typeof utm === 'object' && utm[k] ? String(utm[k]).slice(0, 200) : null);
    // Sunver Growth Engine attribution (Requirement 2): the browser id + the full
    // tag set, kept from the landing page through signup.
    const sgeAid = req.body.sgeAid ? String(req.body.sgeAid).slice(0, 100) : null;
    let attribution = null;
    try {
      const raw = req.body.attribution;
      attribution = typeof raw === 'string' ? JSON.parse(raw) : (raw && typeof raw === 'object' ? raw : null);
    } catch (_) { attribution = null; }
    // WhatsApp opt-in (Requirement 4): unticked by default, as WhatsApp's rules
    // require. Only when the hotel ticks it may the engine message them.
    const whatsappOptIn = ['true', 'on', '1', 'yes'].includes(String(req.body.whatsappOptIn || '').toLowerCase());
    if (!hotelName?.trim()) return res.status(400).json({ success: false, message: 'Hotel name is required.' });
    if (!phone?.trim()) return res.status(400).json({ success: false, message: 'Phone number is required.' });
    if (!email?.trim()) return res.status(400).json({ success: false, message: 'Email address is required.' });
    // Address is OPTIONAL — a hotel can add it later from its profile.
    // GST is OPTIONAL — homestays / unregistered businesses can register without
    // one. If provided, it must be a valid GSTIN (its first two digits drive the
    // CGST/SGST-vs-IGST split on invoices); a blank value bills as IGST 18% and
    // the invoice shows the buyer as "Unregistered".
    if (gstNumber?.trim() && !isValidGstin(gstNumber)) return res.status(400).json({ success: false, message: 'That GST number is not a valid GSTIN (e.g. 29ABCDE1234F1Z5). Leave it blank if you are not GST-registered.' });

    const cleanEmail = email.toLowerCase().trim();
    const { data: existing } = await supabase.from('users').select('id').eq('email', cleanEmail);
    if (existing && existing.length > 0) return res.status(409).json({ success: false, message: 'This email is already in use.' });

    const { generateUserId, generatePassword } = require('../utils/credentials');
    const { sendWelcomeEmail } = require('../utils/email');

    const userId = await generateUserId();
    const password = generatePassword();
    const hashedPassword = await bcrypt.hash(password, 12);
    const trialEndDate = new Date();
    if (!isBuy) trialEndDate.setDate(trialEndDate.getDate() + TRIAL_DAYS);   // free trial (skipped for direct-buy)

    // The logo used to be parsed and then silently dropped — logo_url was never
    // written, so every hotel's logo was NULL while the signup form said
    // "✅ Uploaded".
    const { url: logoUrl } = await uploadHotelLogo(req.file);   // non-fatal: signup proceeds without a logo

    const baseHotel = {
      hotel_name: hotelName.trim(), phone: phone.trim(), email: cleanEmail,
      address: address?.trim() || null, gst_number: gstNumber?.trim() ? gstNumber.trim().toUpperCase() : null,
      logo_url: logoUrl,
      user_id: userId, is_active: true,
      subscription_status: isBuy ? 'expired' : 'trial',   // direct-buy has no trial → must subscribe to activate
      trial_end_date: trialEndDate.toISOString(),
    };
    const utmCols = { utm_source: u('utm_source'), utm_medium: u('utm_medium'), utm_campaign: u('utm_campaign'), utm_content: u('utm_content') };
    const sgeCols = { sge_aid: sgeAid, attribution: attribution || null, whatsapp_opt_in: whatsappOptIn };
    // Self-heal: if migrations 017 (utm_*) / 023 (sge_aid, attribution) / 026
    // (whatsapp_opt_in) haven't run yet, register still works.
    let { data: hotel, error: hotelError } = await supabase.from('hotels').insert({ ...baseHotel, ...utmCols, ...sgeCols }).select().single();
    if (hotelError && /column|schema cache|utm_|sge_|attribution|whatsapp/i.test(hotelError.message || '')) {
      ({ data: hotel, error: hotelError } = await supabase.from('hotels').insert(baseHotel).select().single());
    }
    if (hotelError) throw hotelError;

    const { data: userRow, error: userError } = await supabase.from('users').insert({
      name: hotelName.trim(), email: cleanEmail, password_hash: hashedPassword,
      role: 'hoteladmin', hotel_id: hotel.id, is_active: true,
    }).select('id').single();
    if (userError) {
      // Roll back the just-created hotel so a failed user insert doesn't leave an
      // orphan hotel row and consume the email with no way to log in.
      await supabase.from('hotels').delete().eq('id', hotel.id);
      throw userError;
    }

    // Sunver Growth Engine (Requirement 3): lead_created on signup, and
    // trial_started when a free trial begins. Error-safe; no-ops until the
    // webhook is configured.
    try {
      const sge = require('../utils/sge');
      const party = { ...sge.partyOf(hotel), channel: 'website' };
      const attr = sge.attributionOf(hotel);
      const optIn = { whatsapp_opt_in: whatsappOptIn };
      await sge.enqueue('lead_created', `hotel-${hotel.id}`, { ...party, ...attr, ...optIn });
      if (!isBuy) {
        await sge.enqueue('trial_started', `hotel-${hotel.id}`, {
          ...party, ...attr, ...optIn, trial_days: TRIAL_DAYS, trial_ends_at: hotel.trial_end_date,
        });
      }
    } catch (_) { /* never block signup */ }

    // Auto-login: issue a session token so the just-registered hotel can go
    // straight to choosing/paying for a plan without a separate login step.
    const token = jwt.sign({ id: userRow.id }, process.env.JWT_SECRET, { expiresIn: '30d' });

    // Credentials go ONLY to the address entered on the signup form — this is the
    // one time the plaintext password exists, so a silent failure would strand the
    // hotel. Report the real outcome instead of always saying "check your email".
    let mailed = false;
    let mailError = null;
    try {
      const r = await sendWelcomeEmail({ hotelName: hotelName.trim(), email: cleanEmail, userId, password, trialEndDate });
      mailed = r?.success !== false;
      if (!mailed) mailError = r?.error || 'unknown send failure';
      // Test mode logs instead of sending, so the hotel gets nothing — treat it
      // as "not delivered" for the purposes of showing the fallback below.
      if (r?.mode === 'test') { mailed = false; mailError = 'EMAIL_TEST_MODE is on — nothing was sent'; }
      console.log(`📧 Welcome email → ${cleanEmail} : ${mailed ? 'ok' : 'NOT DELIVERED'}${r?.mode ? ` (${r.mode} mode)` : ''}${mailError ? ` — ${mailError}` : ''}`);
    } catch (e) {
      mailError = e.message;
      console.error(`📧 Welcome email → ${cleanEmail} threw:`, e.message);
    }

    res.status(201).json({
      success: true,
      message: mailed
        ? `Hotel registered successfully! Login credentials have been sent to ${cleanEmail}.`
        : `Hotel registered! We could not email your credentials, so please save them from this screen now.`,
      data: {
        hotelId: hotel.id, hotelName: hotel.hotel_name, userId, trialEndDate, token,
        emailSent: mailed, emailedTo: cleanEmail,
        // Last-resort delivery. The generated password exists in plaintext only
        // here — the DB stores a bcrypt hash — so if the mail did not go out,
        // showing it to the person who just registered (over HTTPS, in their own
        // session) is the difference between a working account and a dead one.
        credentials: mailed ? null : { userId, email: cleanEmail, password },
        intent: isBuy ? 'buy' : 'trial',
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message || 'Server error.' });
  }
});

// POST /api/auth/forgot-password
// Emails a single-use, 1-hour reset LINK (not a password). Always returns a
// generic success so the endpoint can't be used to discover which emails exist.
router.post('/forgot-password', async (req, res) => {
  const generic = { success: true, message: 'If that email is registered, a password reset link has been sent.' };
  try {
    const email = (req.body.email || '').toLowerCase().trim();
    if (!email) return res.json(generic);

    const { data: users } = await supabase.from('users').select('id, name, email').eq('email', email);
    const user = users && users[0];
    if (user) {
      const rawToken  = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex'); // hashed at rest
      const expire    = new Date(Date.now() + 60 * 60 * 1000).toISOString();         // 1 hour

      await supabase.from('users')
        .update({ reset_password_token: tokenHash, reset_password_expire: expire })
        .eq('id', user.id);

      const CLIENT_URL = require('../utils/clientUrl');
      const { sendForgotPasswordEmail } = require('../utils/email');
      const resetUrl = `${CLIENT_URL}/reset-password/${rawToken}`;
      try { await sendForgotPasswordEmail({ email: user.email, name: user.name, resetUrl }); }
      catch (e) { console.error('Reset email error:', e.message); }
    }
    return res.json(generic);
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// POST /api/auth/reset-password/:token
// Verifies the token and sets the user's OWN new password.
router.post('/reset-password/:token', async (req, res) => {
  try {
    const { password } = req.body;
    if (!password || String(password).length < 8) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters.' });
    }

    const tokenHash = crypto.createHash('sha256').update(req.params.token).digest('hex');
    const { data: users } = await supabase.from('users')
      .select('id, reset_password_expire')
      .eq('reset_password_token', tokenHash);
    const user = users && users[0];

    if (!user || !user.reset_password_expire || new Date(user.reset_password_expire).getTime() < Date.now()) {
      return res.status(400).json({ success: false, message: 'This reset link is invalid or has expired. Please request a new one.' });
    }

    const hashed = await bcrypt.hash(password, 12);
    await supabase.from('users')
      .update({ password_hash: hashed, reset_password_token: null, reset_password_expire: null })  // single-use
      .eq('id', user.id);

    return res.json({ success: true, message: 'Password reset successful. You can now log in with your new password.' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// GET /api/auth/me
router.get('/me', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ success: false, message: 'Not authorized.' });
    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    const { data: users } = await supabase.from('users').select('*').eq('id', decoded.id);
    if (!users || users.length === 0) return res.status(404).json({ success: false, message: 'User not found.' });

    const user = users[0];
    // This route verifies the JWT inline rather than going through `protect`,
    // so it has to repeat protect's deactivated-account check — otherwise a
    // hotel disabled by the superadmin keeps getting its profile back until
    // the token expires.
    if (!user.is_active) return res.status(403).json({ success: false, message: 'Account is deactivated.' });

    let hotel = null;
    if (user.hotel_id) {
      const { data } = await supabase.from('hotels').select('*').eq('id', user.hotel_id).single();
      hotel = data;
    }
    res.json({
      success: true,
      user: {
        id: user.id, name: user.name, email: user.email, role: user.role,
        hotel: hotel ? {
          id: hotel.id, hotelName: hotel.hotel_name, logoUrl: hotel.logo_url,
          phone: hotel.phone, address: hotel.address, gstNumber: hotel.gst_number,
          subscriptionStatus: hotel.subscription_status,
          trialStartDate: hotel.trial_start_date, trialEndDate: hotel.trial_end_date,
          planValidFrom: hotel.plan_valid_from, planValidTo: hotel.plan_valid_to,
          // migration 032 switch (raw); the live lock (incl. HMX-down fail-open) is statusLock on GET /hotel/food-orders
          hmxOwnsFoodStatus: hotel.hmx_owns_food_status === true,
        } : null,
      },
    });
  } catch (err) {
    res.status(401).json({ success: false, message: 'Not authorized.' });
  }
});

module.exports = router;