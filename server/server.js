// Gainboard — self-hosted server: accounts, coach data, client check-in links, photo storage.
'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const Database = require('better-sqlite3');

// Load settings from .env next to package.json when present (Docker passes them in instead).
try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch (e) { /* no .env file */ }

const PORT = +process.env.PORT || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const FILES_DIR = path.join(DATA_DIR, 'files');
const WEB_DIR = path.join(__dirname, '..', 'web');
const ORIGINS = (process.env.CORS_ORIGINS || 'capacitor://localhost,http://localhost,https://localhost')
  .split(',').map(s => s.trim()).filter(Boolean);
const SESSION_DAYS = 60;
const PUBLIC_URL = String(process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const APP_NAME = process.env.APP_NAME || 'Gainboard';
const TRIAL_DAYS = Math.max(0, +(process.env.TRIAL_DAYS ?? 14));
const EMAIL = { provider: (process.env.EMAIL_PROVIDER || 'console').toLowerCase(), key: process.env.EMAIL_API_KEY || '', from: process.env.EMAIL_FROM || '' };
const STRIPE_KEY = process.env.STRIPE_SECRET_KEY || '';
const stripe = STRIPE_KEY ? require('stripe')(STRIPE_KEY) : null;
const PRICES = [['monthly', process.env.STRIPE_PRICE_MONTHLY], ['yearly', process.env.STRIPE_PRICE_YEARLY], ['solo', process.env.STRIPE_PRICE_SOLO]].filter(p => p[1]);
// Which plans each kind of account may buy. Client accounts linked to a coach are free.
const PLANS_FOR = { coach: ['monthly', 'yearly'], solo: ['solo'], client: [] };
if (!process.env.PUBLIC_URL) console.warn('PUBLIC_URL is not set: password-reset and payment links will point at ' + PUBLIC_URL);
if (stripe && !PRICES.length) console.warn('STRIPE_SECRET_KEY is set but no STRIPE_PRICE_MONTHLY / STRIPE_PRICE_YEARLY: nobody can subscribe.');

fs.mkdirSync(FILES_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, 'proof.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS coach_state(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, json TEXT NOT NULL, updated TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS codes(code TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS client_meta(code TEXT PRIMARY KEY REFERENCES codes(code) ON DELETE CASCADE, name TEXT, unit TEXT, share INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS submissions(id TEXT PRIMARY KEY, code TEXT NOT NULL REFERENCES codes(code) ON DELETE CASCADE, date TEXT NOT NULL, weight REAL NOT NULL, workouts INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '', photo TEXT NOT NULL DEFAULT '', created TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS sub_code ON submissions(code);
CREATE TABLE IF NOT EXISTS admins(id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, created TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admin_sessions(token TEXT PRIMARY KEY, admin_id TEXT NOT NULL REFERENCES admins(id) ON DELETE CASCADE, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, code TEXT NOT NULL REFERENCES codes(code) ON DELETE CASCADE, sender TEXT NOT NULL, checkin_id TEXT, text TEXT NOT NULL, created TEXT NOT NULL, read_at TEXT);
CREATE INDEX IF NOT EXISTS msg_code ON messages(code);
CREATE TABLE IF NOT EXISTS shares(id TEXT PRIMARY KEY, code TEXT NOT NULL REFERENCES codes(code) ON DELETE CASCADE, kind TEXT NOT NULL, tpl TEXT NOT NULL, fmt TEXT NOT NULL, image TEXT NOT NULL, caption TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, responded TEXT);
CREATE INDEX IF NOT EXISTS share_code ON shares(code);
CREATE TABLE IF NOT EXISTS meal_logs(id TEXT PRIMARY KEY, code TEXT NOT NULL REFERENCES codes(code) ON DELETE CASCADE, date TEXT NOT NULL, adherence TEXT NOT NULL, meals TEXT NOT NULL DEFAULT '[]', kcal REAL, protein REAL, note TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL, UNIQUE(code, date));
CREATE TABLE IF NOT EXISTS workout_logs(id TEXT PRIMARY KEY, code TEXT NOT NULL REFERENCES codes(code) ON DELETE CASCADE, date TEXT NOT NULL, day_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', items TEXT NOT NULL DEFAULT '[]', note TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, updated TEXT NOT NULL, UNIQUE(code, date));
CREATE TABLE IF NOT EXISTS photos(id TEXT PRIMARY KEY, code TEXT NOT NULL REFERENCES codes(code) ON DELETE CASCADE, url TEXT NOT NULL, pose TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', created TEXT NOT NULL, seen INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS photo_code ON photos(code);
CREATE TABLE IF NOT EXISTS resets(hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS files(name TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id) ON DELETE CASCADE, code TEXT REFERENCES codes(code) ON DELETE CASCADE, created TEXT NOT NULL);
`);
// Custom goal values on client check-ins (v1.3).
if (!db.prepare('PRAGMA table_info(submissions)').all().some(c => c.name === 'value')) db.exec('ALTER TABLE submissions ADD COLUMN value REAL');
// Billing columns (added in v1.1; safe to run on an existing database).
const cols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
for (const [c, t] of [['display_name', 'TEXT'], ['bio', 'TEXT'], ['location', 'TEXT'], ['avatar', 'TEXT'], ['role', 'TEXT'], ['client_code', 'TEXT'], ['coach_slug', 'TEXT'], ['coach_code', 'TEXT'], ['listed', 'INTEGER'], ['stripe_customer', 'TEXT'], ['sub_id', 'TEXT'], ['sub_status', 'TEXT'], ['plan', 'TEXT'], ['period_end', 'INTEGER'], ['cancel_at_end', 'INTEGER'], ['comped', 'INTEGER'], ['trial_until', 'INTEGER']])
  if (!cols.includes(c)) db.exec(`ALTER TABLE users ADD COLUMN ${c} ${t}`);
// Sign-in with Google, Apple and Facebook: one row per linked provider account (added in v1.3).
db.exec(`CREATE TABLE IF NOT EXISTS identities(provider TEXT NOT NULL, sub TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, email TEXT, created TEXT NOT NULL, PRIMARY KEY(provider, sub));
CREATE INDEX IF NOT EXISTS identities_user ON identities(user_id);
CREATE INDEX IF NOT EXISTS users_client_code ON users(client_code);
CREATE UNIQUE INDEX IF NOT EXISTS users_coach_slug ON users(coach_slug);
CREATE UNIQUE INDEX IF NOT EXISTS users_coach_code ON users(coach_code);
CREATE TABLE IF NOT EXISTS join_requests(id TEXT PRIMARY KEY, coach_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, goal TEXT, note TEXT, status TEXT NOT NULL, created TEXT NOT NULL, decided TEXT);
CREATE INDEX IF NOT EXISTS join_requests_coach ON join_requests(coach_id, status);
CREATE INDEX IF NOT EXISTS join_requests_user ON join_requests(user_id);`);
const ROLES = ['coach', 'solo', 'client'];
const roleOf = u => (u && ROLES.includes(u.role) ? u.role : 'coach');

const now = () => new Date().toISOString();
const rid = (n = 16) => crypto.randomBytes(n).toString('base64url');
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isCode = s => typeof s === 'string' && /^[A-Za-z0-9_-]{12,64}$/.test(s);
const isFileUrl = s => typeof s === 'string' && /^\/files\/[A-Za-z0-9_-]{16,64}\.(jpg|png|webp)$/.test(s);
const str = (s, max) => String(s ?? '').slice(0, max);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Security headers + CORS for the native apps.
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
  });
  const o = req.headers.origin;
  if (o && ORIGINS.includes(o)) {
    res.set({ 'Access-Control-Allow-Origin': o, 'Vary': 'Origin', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS' });
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  next();
});

// Very small rate limiter (per IP, per bucket).
const hits = new Map();
function limit(bucket, max, windowMs) {
  return (req, res, next) => {
    const k = bucket + req.ip, t = Date.now();
    const h = (hits.get(k) || []).filter(x => t - x < windowMs);
    if (h.length >= max) return res.status(429).json({ error: 'Too many attempts. Try again in a minute.' });
    h.push(t); hits.set(k, h); next();
  };
}
setInterval(() => { const t = Date.now(); for (const [k, v] of hits) if (!v.some(x => t - x < 3600e3)) hits.delete(k); }, 600e3).unref();

const json = express.json({ limit: '2mb' });
const raw = express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '8mb' });

function auth(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  const s = m && db.prepare('SELECT user_id, created FROM sessions WHERE token=?').get(m[1]);
  if (!s || Date.now() - s.created > SESSION_DAYS * 864e5) return res.status(401).json({ error: 'Please sign in.' });
  req.uid = s.user_id; req.token = m[1]; next();
}
function newSession(uid) { const token = rid(32); db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(token, uid, Date.now()); return token; }
const sha = t => crypto.createHash('sha256').update(String(t)).digest('hex');

/* ---------- email ---------- */
async function sendEmail(to, subject, text, html) {
  const { provider, key, from } = EMAIL;
  if (provider === 'resend') {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify({ from, to: [to], subject, text, html }) });
    if (!r.ok) throw new Error('Resend ' + r.status + ' ' + await r.text());
  } else if (provider === 'postmark') {
    const r = await fetch('https://api.postmarkapp.com/email', { method: 'POST', headers: { 'X-Postmark-Server-Token': key, Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({ From: from, To: to, Subject: subject, TextBody: text, HtmlBody: html, MessageStream: 'outbound' }) });
    if (!r.ok) throw new Error('Postmark ' + r.status + ' ' + await r.text());
  } else {
    console.log(`\n[email: not sent, EMAIL_PROVIDER=console]\nTo: ${to}\nSubject: ${subject}\n${text}\n`);
  }
}
const escH = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- billing ---------- */
const ACTIVE = ['active', 'trialing', 'past_due'];
let priceCache = null, priceAt = 0;
async function plans() {
  if (!stripe) return [];
  if (priceCache && Date.now() - priceAt < 3600e3) return priceCache;
  const out = [];
  for (const [id, price] of PRICES) {
    try { const p = await stripe.prices.retrieve(price); out.push({ id, amount: p.unit_amount, currency: p.currency, interval: p.recurring ? p.recurring.interval : null }); }
    catch (e) { console.error('Stripe price ' + price + ': ' + e.message); }
  }
  if (out.length === PRICES.length) { priceCache = out; priceAt = Date.now(); }
  return out;
}
function billingOf(u) {
  if (roleOf(u) === 'client') return { enabled: false, active: true, free: true };
  if (!stripe) return { enabled: false, active: true };
  const trialEnds = Math.max(new Date(u.created).getTime() + TRIAL_DAYS * 864e5, u.trial_until || 0);
  const subscribed = ACTIVE.includes(u.sub_status) || !!u.comped;
  return {
    enabled: true, subscribed, comped: !!u.comped, active: subscribed || Date.now() < trialEnds,
    status: u.sub_status || 'none', plan: u.plan || null, trialStart: u.created, trialEndsAt: new Date(trialEnds).toISOString(),
    periodEnd: u.period_end ? new Date(u.period_end * 1000).toISOString() : null, cancelAtPeriodEnd: !!u.cancel_at_end, hasCustomer: !!u.stripe_customer,
  };
}
const userRow = id => db.prepare('SELECT * FROM users WHERE id=?').get(id);
// Blocks changes (not reading) once the trial is over and there is no active subscription.
// Coach and Solo accounts only: client accounts use their check-in page instead.
function staff(req, res, next) {
  if (roleOf(userRow(req.uid)) === 'client') return res.status(403).json({ error: 'This is a client account. Open your check-in page instead.' });
  next();
}
function paid(req, res, next) {
  if (!stripe || billingOf(userRow(req.uid)).active) return next();
  res.status(402).json({ error: 'Your free trial has ended. Choose a plan to keep editing.', code: 'payment_required' });
}
function applySubscription(sub) {
  const item = sub.items && sub.items.data && sub.items.data[0];
  const priceId = item && item.price && item.price.id;
  const plan = (PRICES.find(p => p[1] === priceId) || [null])[0];
  const end = sub.current_period_end || (item && item.current_period_end) || null;
  const customer = typeof sub.customer === 'string' ? sub.customer : sub.customer && sub.customer.id;
  const r = db.prepare('UPDATE users SET sub_id=?, sub_status=?, plan=?, period_end=?, cancel_at_end=? WHERE stripe_customer=?')
    .run(sub.id, sub.status, plan, end, sub.cancel_at_period_end ? 1 : 0, customer);
  if (!r.changes && sub.metadata && sub.metadata.user_id)
    db.prepare('UPDATE users SET stripe_customer=?, sub_id=?, sub_status=?, plan=?, period_end=?, cancel_at_end=? WHERE id=?')
      .run(customer, sub.id, sub.status, plan, end, sub.cancel_at_period_end ? 1 : 0, sub.metadata.user_id);
}

/* ---------- Stripe webhook ---------- */
app.post('/api/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
  if (!stripe) return res.sendStatus(404);
  let ev;
  try { ev = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET || ''); }
  catch (e) { return res.status(400).send('Bad signature'); }
  try {
    const o = ev.data.object;
    if (ev.type === 'checkout.session.completed' && o.mode === 'subscription' && o.subscription) {
      if (o.client_reference_id && o.customer) db.prepare('UPDATE users SET stripe_customer=? WHERE id=? AND (stripe_customer IS NULL OR stripe_customer=?)').run(o.customer, o.client_reference_id, o.customer);
      applySubscription(await stripe.subscriptions.retrieve(o.subscription));
    } else if (/^customer\.subscription\.(created|updated|deleted|paused|resumed)$/.test(ev.type)) {
      applySubscription(o);
    }
    res.json({ received: true });
  } catch (e) { console.error('Webhook ' + ev.type + ': ' + e.message); res.status(500).send('Webhook error'); }
});

/* ---------- accounts ---------- */
app.post('/api/auth/signup', limit('auth', 10, 60e3), json, (req, res) => {
  req.body = req.body || {};
  const email = str(req.body.email, 200).trim().toLowerCase(), pw = String(req.body.password || '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email.' });
  if (pw.length < 8) return res.status(400).json({ error: 'Use a password of at least 8 characters.' });
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) return res.status(409).json({ error: 'That email already has an account. Sign in instead.' });
  const r = roleFromBody(req.body);
  if (r.error) return res.status(400).json({ error: r.error });
  const id = createUser(email, bcrypt.hashSync(pw, 11), r);
  res.json(sessionReply(id));
});
// Role and coach link for a new account: coach (default), solo, or client (needs their check-in code).
function roleFromBody(b) {
  const role = ROLES.includes(b && b.role) ? b.role : 'coach';
  if (role !== 'client') return { role, code: null };
  const code = b.code;
  if (code == null || code === '') return { role, code: null }; // they'll find their coach after signing up
  if (!isCode(code) || !db.prepare('SELECT 1 FROM codes WHERE code=?').get(code)) return { error: 'This check-in link is not active. Ask your coach for a new one.' };
  if (db.prepare('SELECT 1 FROM users WHERE client_code=?').get(code)) return { error: 'Someone already created an account from this check-in link. Sign in instead, or ask your coach for your own link.' };
  return { role, code };
}
function createUser(email, passHash, r) {
  const id = rid(12);
  db.prepare('INSERT INTO users(id, email, pass, created, role, client_code) VALUES(?,?,?,?,?,?)').run(id, email, passHash, now(), r.role, r.code);
  return id;
}
function accountInfo(u) {
  const cc = roleOf(u) === 'client' && u.client_code && db.prepare('SELECT 1 FROM codes WHERE code=?').get(u.client_code) ? u.client_code : null;
  return { email: u.email, role: roleOf(u), clientCode: cc, hasPassword: !!u.pass,
    signIns: db.prepare('SELECT provider FROM identities WHERE user_id=?').all(u.id).map(r => r.provider),
    profile: { name: u.display_name || '', bio: u.bio || '', location: u.location || '', avatar: u.avatar || '' } };
}
const sessionReply = id => ({ token: newSession(id), ...accountInfo(userRow(id)) });
app.post('/api/auth/login', limit('auth', 10, 60e3), json, (req, res) => {
  req.body = req.body || {};
  const email = str(req.body.email, 200).trim().toLowerCase();
  const u = db.prepare('SELECT id, pass FROM users WHERE email=?').get(email);
  if (u && !u.pass) return res.status(401).json({ error: 'This account signs in with Google, Apple or Facebook. Use that button, or tap "Forgot password?" to set a password.' });
  if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.pass)) return res.status(401).json({ error: 'Email or password is wrong.' });
  res.json(sessionReply(u.id));
});
app.post('/api/auth/logout', auth, (req, res) => { db.prepare('DELETE FROM sessions WHERE token=?').run(req.token); res.json({ ok: true }); });
app.get('/api/me', auth, async (req, res) => {
  const u = userRow(req.uid), allowed = PLANS_FOR[roleOf(u)];
  res.json({ ...accountInfo(u), billing: { ...billingOf(u), plans: (await plans()).filter(p => allowed.includes(p.id)) } });
});
// Profile: name, location, short bio and photo for the signed-in account.
app.put('/api/me/profile', auth, json, (req, res) => {
  const b = req.body || {};
  db.prepare('UPDATE users SET display_name=?, bio=?, location=? WHERE id=?').run(str(b.name, 80).trim(), str(b.bio, 300).trim(), str(b.location, 80).trim(), req.uid);
  res.json(accountInfo(userRow(req.uid)).profile);
});
app.post('/api/me/avatar', auth, limit('up', 20, 60e3), raw, (req, res) => {
  const url = saveFile(req, { uid: req.uid });
  if (!url) return res.status(400).json({ error: 'Send a JPEG, PNG or WebP image.' });
  db.prepare('UPDATE users SET avatar=? WHERE id=?').run(url, req.uid);
  res.json(accountInfo(userRow(req.uid)).profile);
});
app.delete('/api/me/avatar', auth, (req, res) => {
  db.prepare('UPDATE users SET avatar=NULL WHERE id=?').run(req.uid);
  res.json(accountInfo(userRow(req.uid)).profile);
});
// A client account moving to a new coach (or a new link from the same coach).
app.post('/api/me/link', auth, limit('auth', 10, 60e3), json, (req, res) => {
  const u = userRow(req.uid);
  if (roleOf(u) !== 'client') return res.status(400).json({ error: 'Only client accounts can link to a coach.' });
  const code = (req.body || {}).code;
  if (u.client_code === code) return res.json(accountInfo(u));
  const r = roleFromBody({ role: 'client', code });
  if (r.error) return res.status(400).json({ error: r.error });
  db.prepare('UPDATE users SET client_code=? WHERE id=?').run(code, u.id);
  res.json(accountInfo(userRow(u.id)));
});

/* ---------- password reset ---------- */
app.post('/api/auth/forgot', limit('forgot', 5, 60e3), json, async (req, res) => {
  const email = str((req.body || {}).email, 200).trim().toLowerCase();
  const u = email && db.prepare('SELECT id FROM users WHERE email=?').get(email);
  // Same answer whether or not the account exists, so emails can't be probed.
  res.json({ ok: true });
  if (!u) return;
  const token = rid(32);
  db.prepare('DELETE FROM resets WHERE user_id=? OR expires<?').run(u.id, Date.now());
  db.prepare('INSERT INTO resets VALUES(?,?,?)').run(sha(token), u.id, Date.now() + 3600e3);
  const link = `${PUBLIC_URL}/#reset-${token}`;
  try {
    await sendEmail(email, `Reset your ${APP_NAME} password`,
      `Someone asked to reset the password for your ${APP_NAME} account.\n\nChoose a new password here (the link works for 1 hour, once):\n${link}\n\nIf this wasn't you, ignore this email. Your password stays the same.`,
      `<p>Someone asked to reset the password for your ${escH(APP_NAME)} account.</p><p><a href="${escH(link)}" style="display:inline-block;background:#2456c7;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:600">Choose a new password</a></p><p>The link works once, for 1 hour. If this wasn't you, ignore this email. Your password stays the same.</p>`);
  } catch (e) { console.error('Reset email failed: ' + e.message); }
});
app.post('/api/auth/reset', limit('auth', 10, 60e3), json, (req, res) => {
  const b = req.body || {}, pw = String(b.password || '');
  const r = typeof b.token === 'string' && db.prepare('SELECT user_id, expires FROM resets WHERE hash=?').get(sha(b.token));
  if (!r || r.expires < Date.now()) return res.status(400).json({ error: 'This reset link has expired or was already used. Ask for a new one.' });
  if (pw.length < 8) return res.status(400).json({ error: 'Use a password of at least 8 characters.' });
  db.transaction(() => {
    db.prepare('UPDATE users SET pass=? WHERE id=?').run(bcrypt.hashSync(pw, 11), r.user_id);
    db.prepare('DELETE FROM resets WHERE user_id=?').run(r.user_id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(r.user_id);
  })();
  res.json(sessionReply(r.user_id));
});

/* ---------- sign in with Google, Apple and Facebook ---------- */
// Each provider switches on when its keys are in .env. Redirect URL for every provider:
//   PUBLIC_URL/api/oauth/<google|apple|facebook>/callback
const env = process.env;
const b64url = b => Buffer.from(b).toString('base64url');
const jwtPayload = t => { try { return JSON.parse(Buffer.from(String(t).split('.')[1], 'base64url').toString()); } catch (e) { return null; } };
async function postForm(url, data) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(data) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${url} ${r.status} ${JSON.stringify(j).slice(0, 300)}`);
  return j;
}
// Apple wants a short-lived client secret signed with your .p8 key (ES256).
function appleSecret() {
  const t = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: env.APPLE_KEY_ID }));
  const body = b64url(JSON.stringify({ iss: env.APPLE_TEAM_ID, iat: t, exp: t + 600, aud: 'https://appleid.apple.com', sub: env.APPLE_CLIENT_ID }));
  const key = String(env.APPLE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  const sig = crypto.sign('sha256', Buffer.from(head + '.' + body), { key, dsaEncoding: 'ieee-p1363' });
  return head + '.' + body + '.' + b64url(sig);
}
const cb = p => `${PUBLIC_URL}/api/oauth/${p}/callback`;
const FB = 'v21.0';
const OAUTH = {
  google: {
    name: 'Google', ready: () => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    url: st => 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: cb('google'), response_type: 'code', scope: 'openid email profile', state: st, prompt: 'select_account' }),
    async profile(code) {
      const t = await postForm('https://oauth2.googleapis.com/token', { code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: cb('google'), grant_type: 'authorization_code' });
      const p = jwtPayload(t.id_token); // received straight from Google over TLS, so its contents can be trusted
      if (!p || p.aud !== env.GOOGLE_CLIENT_ID) throw new Error('Google token audience mismatch');
      return { sub: p.sub, email: p.email, verified: p.email_verified === true || p.email_verified === 'true' };
    },
  },
  apple: {
    name: 'Apple', ready: () => !!(env.APPLE_CLIENT_ID && env.APPLE_TEAM_ID && env.APPLE_KEY_ID && env.APPLE_PRIVATE_KEY),
    url: st => 'https://appleid.apple.com/auth/authorize?' + new URLSearchParams({ client_id: env.APPLE_CLIENT_ID, redirect_uri: cb('apple'), response_type: 'code', response_mode: 'form_post', scope: 'name email', state: st }),
    async profile(code) {
      const t = await postForm('https://appleid.apple.com/auth/token', { code, client_id: env.APPLE_CLIENT_ID, client_secret: appleSecret(), redirect_uri: cb('apple'), grant_type: 'authorization_code' });
      const p = jwtPayload(t.id_token);
      if (!p || p.aud !== env.APPLE_CLIENT_ID) throw new Error('Apple token audience mismatch');
      return { sub: p.sub, email: p.email, verified: p.email_verified === true || p.email_verified === 'true' };
    },
  },
  facebook: {
    name: 'Facebook', ready: () => !!(env.FACEBOOK_APP_ID && env.FACEBOOK_APP_SECRET),
    url: st => `https://www.facebook.com/${FB}/dialog/oauth?` + new URLSearchParams({ client_id: env.FACEBOOK_APP_ID, redirect_uri: cb('facebook'), response_type: 'code', scope: 'email,public_profile', state: st }),
    async profile(code) {
      const q = new URLSearchParams({ client_id: env.FACEBOOK_APP_ID, client_secret: env.FACEBOOK_APP_SECRET, redirect_uri: cb('facebook'), code });
      const tr = await fetch(`https://graph.facebook.com/${FB}/oauth/access_token?` + q); const t = await tr.json();
      if (!tr.ok || !t.access_token) throw new Error('Facebook token ' + tr.status);
      const proof = crypto.createHmac('sha256', env.FACEBOOK_APP_SECRET).update(t.access_token).digest('hex');
      const mr = await fetch(`https://graph.facebook.com/${FB}/me?` + new URLSearchParams({ fields: 'id,email', access_token: t.access_token, appsecret_proof: proof })); const m = await mr.json();
      if (!mr.ok || !m.id) throw new Error('Facebook profile ' + mr.status);
      return { sub: m.id, email: m.email, verified: !!m.email }; // Facebook only shares confirmed emails
    },
  },
};
// Short-lived state for each sign-in attempt, and one-time tickets that hand the session to the page.
const oauthStates = new Map(), oauthTickets = new Map();
setInterval(() => { const t = Date.now(); for (const m of [oauthStates, oauthTickets]) for (const [k, v] of m) if (v.exp < t) m.delete(k); }, 60e3).unref();
const backTo = frag => `${PUBLIC_URL}/#${frag}`;
const oauthFail = (res, text) => res.redirect(303, backTo('signin-error-' + encodeURIComponent(text)));

app.get('/api/oauth/:p/start', limit('oauth', 30, 60e3), (req, res) => {
  const P = OAUTH[req.params.p];
  if (!P || !P.ready()) return oauthFail(res, 'That sign-in option isn’t set up yet.');
  const q = req.query, role = ROLES.includes(q.role) ? q.role : 'coach';
  const st = rid(24);
  oauthStates.set(st, { p: req.params.p, role, code: isCode(q.code) ? q.code : null, plan: /^[a-z]{2,20}$/.test(q.plan || '') ? q.plan : null, exp: Date.now() + 600e3 });
  res.redirect(303, P.url(st));
});
async function oauthCallback(req, res) {
  const p = req.params.p, P = OAUTH[p], src = req.method === 'POST' ? (req.body || {}) : req.query;
  const st = oauthStates.get(String(src.state || ''));
  if (st) oauthStates.delete(String(src.state));
  if (!P || !st || st.p !== p || st.exp < Date.now()) return oauthFail(res, 'That sign-in took too long or was already used. Please try again.');
  if (src.error || !src.code) return oauthFail(res, 'Sign-in was cancelled.');
  let prof;
  try { prof = await P.profile(String(src.code)); } catch (e) { console.error(`OAuth ${p}: ${e.message}`); return oauthFail(res, `${P.name} sign-in didn’t work. Please try again.`); }
  const email = String(prof.email || '').trim().toLowerCase();
  let user = db.prepare('SELECT u.* FROM identities i JOIN users u ON u.id=i.user_id WHERE i.provider=? AND i.sub=?').get(p, String(prof.sub));
  if (!user) {
    if (!email || !prof.verified) return oauthFail(res, `${P.name} didn’t share a confirmed email address, so we can’t sign you in that way. Use email and password instead.`);
    user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
    if (!user) {
      const r = roleFromBody({ role: st.role, code: st.code });
      if (r.error) return oauthFail(res, r.error);
      user = userRow(createUser(email, '', r));
    }
    db.prepare('INSERT OR IGNORE INTO identities VALUES(?,?,?,?,?)').run(p, String(prof.sub), user.id, email, now());
  }
  // A client opening a new coach's link links to it straight away.
  if (roleOf(user) === 'client' && st.code && st.code !== user.client_code && !roleFromBody({ role: 'client', code: st.code }).error)
    db.prepare('UPDATE users SET client_code=? WHERE id=?').run(st.code, user.id);
  const ticket = rid(24);
  oauthTickets.set(ticket, { uid: user.id, plan: st.plan, exp: Date.now() + 120e3 });
  res.redirect(303, backTo('signin-' + ticket));
}
app.get('/api/oauth/:p/callback', limit('oauth', 30, 60e3), oauthCallback);
app.post('/api/oauth/:p/callback', limit('oauth', 30, 60e3), express.urlencoded({ extended: false, limit: '20kb' }), oauthCallback); // Apple posts back
app.post('/api/oauth/redeem', limit('oauth', 30, 60e3), json, (req, res) => {
  const k = String((req.body || {}).ticket || ''), t = oauthTickets.get(k);
  oauthTickets.delete(k);
  if (!t || t.exp < Date.now() || !userRow(t.uid)) return res.status(400).json({ error: 'That sign-in link expired. Please try again.' });
  res.json({ ...sessionReply(t.uid), plan: t.plan });
});
// Facebook "data deletion callback": removes what Facebook Login gave us (the link between the accounts).
app.post('/api/oauth/facebook/delete', express.urlencoded({ extended: false, limit: '20kb' }), (req, res) => {
  const [sig, payload] = String((req.body || {}).signed_request || '').split('.');
  if (!env.FACEBOOK_APP_SECRET || !sig || !payload) return res.status(400).json({ error: 'Bad request' });
  const want = crypto.createHmac('sha256', env.FACEBOOK_APP_SECRET).update(payload).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return res.status(400).json({ error: 'Bad signature' });
  let data; try { data = JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch (e) { return res.status(400).json({ error: 'Bad payload' }); }
  db.prepare("DELETE FROM identities WHERE provider='facebook' AND sub=?").run(String(data.user_id || ''));
  const code = rid(9);
  res.json({ url: `${PUBLIC_URL}/privacy.html#delete-data`, confirmation_code: code });
});

/* ---------- payments (Stripe Checkout + Customer Portal) ---------- */
// Public: plans for the sign-up page (no account needed).
app.get('/api/public/plans', limit('pub', 60, 60e3), async (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.json({ billing: !!stripe, trialDays: TRIAL_DAYS, plans: await plans(), signIns: Object.keys(OAUTH).filter(k => OAUTH[k].ready()) });
});
app.post('/api/billing/checkout', auth, limit('bill', 20, 60e3), json, async (req, res) => {
  if (!stripe) return res.status(404).json({ error: 'Payments are not set up on this server.' });
  const u = userRow(req.uid), want = (req.body || {}).plan;
  if (roleOf(u) === 'client') return res.status(400).json({ error: 'Client accounts linked to a coach are free.' });
  const price = PLANS_FOR[roleOf(u)].includes(want) && (PRICES.find(p => p[0] === want) || [])[1];
  if (!price) return res.status(400).json({ error: 'Pick a plan.' });
  if (ACTIVE.includes(u.sub_status)) return res.status(409).json({ error: 'You already have a plan. Use Manage billing to change it.' });
  try {
    let customer = u.stripe_customer;
    if (!customer) {
      customer = (await stripe.customers.create({ email: u.email, metadata: { user_id: u.id } })).id;
      db.prepare('UPDATE users SET stripe_customer=? WHERE id=?').run(customer, u.id);
    }
    // Coaches who have never subscribed keep whatever is left of their free trial: the card is charged when it ends.
    const left = u.sub_id ? 0 : Math.floor((Date.parse(billingOf(u).trialEndsAt) - Date.now()) / 864e5);
    const s = await stripe.checkout.sessions.create({
      mode: 'subscription', customer, client_reference_id: u.id,
      line_items: [{ price, quantity: 1 }], allow_promotion_codes: true,
      subscription_data: { metadata: { user_id: u.id }, ...(left >= 1 ? { trial_period_days: Math.min(left, 730) } : {}) },
      success_url: `${PUBLIC_URL}/#billing-success`, cancel_url: `${PUBLIC_URL}/#account`,
    });
    res.json({ url: s.url });
  } catch (e) { console.error('Checkout: ' + e.message); res.status(502).json({ error: 'Payments are unavailable right now. Try again shortly.' }); }
});
app.post('/api/billing/portal', auth, limit('bill', 20, 60e3), async (req, res) => {
  const u = userRow(req.uid);
  if (!stripe || !u.stripe_customer) return res.status(400).json({ error: 'No billing account yet.' });
  try { res.json({ url: (await stripe.billingPortal.sessions.create({ customer: u.stripe_customer, return_url: `${PUBLIC_URL}/#account` })).url }); }
  catch (e) { console.error('Portal: ' + e.message); res.status(502).json({ error: 'Billing is unavailable right now. Try again shortly.' }); }
});
app.post('/api/me/password', auth, limit('auth', 10, 60e3), json, (req, res) => {
  req.body = req.body || {};
  const u = db.prepare('SELECT pass FROM users WHERE id=?').get(req.uid);
  if (u.pass && !bcrypt.compareSync(String(req.body.current || ''), u.pass)) return res.status(401).json({ error: 'Current password is wrong.' });
  if (String(req.body.next || '').length < 8) return res.status(400).json({ error: 'Use at least 8 characters.' });
  db.prepare('UPDATE users SET pass=? WHERE id=?').run(bcrypt.hashSync(String(req.body.next), 11), req.uid);
  db.prepare('DELETE FROM sessions WHERE user_id=? AND token<>?').run(req.uid, req.token);
  res.json({ ok: true });
});
// Account deletion (required by Apple and Google for apps with sign-up).
// Deletes a coach with their clients, check-ins and photos; cancels any Stripe subscription first.
async function deleteUser(uid) {
  const u = userRow(uid);
  if (!u) return;
  if (stripe && u.sub_id && ACTIVE.includes(u.sub_status)) {
    try { await stripe.subscriptions.cancel(u.sub_id); }
    catch (e) { console.error('Cancel on delete: ' + e.message); const er = new Error('Could not cancel the subscription in Stripe. Try again, or cancel it in Stripe first.'); er.status = 502; throw er; }
  }
  const names = db.prepare('SELECT name FROM files WHERE user_id=? OR code IN (SELECT code FROM codes WHERE user_id=?)').all(uid, uid);
  db.prepare('DELETE FROM users WHERE id=?').run(uid);
  for (const f of names) fs.rm(path.join(FILES_DIR, f.name), () => {});
}
app.delete('/api/me', auth, async (req, res) => {
  try { await deleteUser(req.uid); res.json({ ok: true }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* ---------- owner dashboard (/admin) ---------- */
const ADMIN_HOURS = 12;
function adminAuth(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  const s = m && db.prepare('SELECT admin_id, created FROM admin_sessions WHERE token=?').get(m[1]);
  if (!s || Date.now() - s.created > ADMIN_HOURS * 3600e3) return res.status(401).json({ error: 'Please sign in as an admin.' });
  req.aid = s.admin_id; req.atoken = m[1]; next();
}
app.post('/api/admin/login', limit('admin', 5, 60e3), json, (req, res) => {
  const b = req.body || {};
  const a = db.prepare('SELECT id, pass FROM admins WHERE email=?').get(str(b.email, 200).trim().toLowerCase());
  if (!a || !bcrypt.compareSync(String(b.password || ''), a.pass)) return res.status(401).json({ error: 'Email or password is wrong.' });
  db.prepare('DELETE FROM admin_sessions WHERE created<?').run(Date.now() - ADMIN_HOURS * 3600e3);
  const token = rid(32);
  db.prepare('INSERT INTO admin_sessions VALUES(?,?,?)').run(token, a.id, Date.now());
  res.json({ token });
});
app.post('/api/admin/logout', adminAuth, (req, res) => { db.prepare('DELETE FROM admin_sessions WHERE token=?').run(req.atoken); res.json({ ok: true }); });
app.get('/api/admin/me', adminAuth, (req, res) => res.json({ email: db.prepare('SELECT email FROM admins WHERE id=?').get(req.aid).email, billing: !!stripe, trialDays: TRIAL_DAYS }));
app.post('/api/admin/password', adminAuth, limit('admin', 5, 60e3), json, (req, res) => {
  const b = req.body || {}, a = db.prepare('SELECT pass FROM admins WHERE id=?').get(req.aid);
  if (!bcrypt.compareSync(String(b.current || ''), a.pass)) return res.status(401).json({ error: 'Current password is wrong.' });
  if (String(b.next || '').length < 12) return res.status(400).json({ error: 'Use at least 12 characters for the admin password.' });
  db.prepare('UPDATE admins SET pass=? WHERE id=?').run(bcrypt.hashSync(String(b.next), 12), req.aid);
  db.prepare('DELETE FROM admin_sessions WHERE admin_id=? AND token<>?').run(req.aid, req.atoken);
  res.json({ ok: true });
});

function coachRows() {
  const users = db.prepare('SELECT * FROM users ORDER BY created DESC').all();
  const states = new Map(db.prepare('SELECT user_id, json, updated FROM coach_state').all().map(r => [r.user_id, r]));
  const subs = new Map(db.prepare(`SELECT c.user_id, COUNT(s.id) n, MAX(s.created) last FROM codes c JOIN submissions s ON s.code=c.code GROUP BY c.user_id`).all().map(r => [r.user_id, r]));
  const lastSeen = new Map(db.prepare('SELECT user_id, MAX(created) t FROM sessions GROUP BY user_id').all().map(r => [r.user_id, r.t]));
  return users.map(u => {
    const st = states.get(u.id); let clients = 0, brand = '', sample = false;
    if (st) { try { const j = JSON.parse(st.json); clients = (j.clients || []).length; brand = (j.brand && j.brand.name) || ''; sample = !!j.sample; } catch (e) {} }
    const b = billingOf(u), sb = subs.get(u.id) || {};
    const state = !b.enabled ? 'free' : b.comped ? 'comped' : ACTIVE.includes(u.sub_status) ? (u.sub_status === 'past_due' ? 'past_due' : 'paying') : b.active ? 'trial' : 'expired';
    return {
      id: u.id, email: u.email, role: roleOf(u), name: brand, created: u.created, state, plan: u.plan || null, trialEndsAt: b.trialEndsAt || null,
      periodEnd: b.periodEnd || null, cancelAtPeriodEnd: !!u.cancel_at_end, stripeCustomer: u.stripe_customer || null,
      clients, sampleOnly: sample, clientCheckins: sb.n || 0, lastClientCheckin: sb.last || null,
      lastSaved: st ? st.updated : null, lastSignIn: lastSeen.get(u.id) ? new Date(lastSeen.get(u.id)).toISOString() : null,
    };
  });
}
app.get('/api/admin/overview', adminAuth, async (req, res) => {
  const all = coachRows(), rows = all.filter(r => r.role !== 'client'), t = Date.now(), ago = d => new Date(t - d * 864e5).toISOString();
  const count = st => rows.filter(r => r.state === st).length;
  const ps = await plans(), price = id => ps.find(p => p.id === id);
  let mrr = 0, cur = (ps[0] && ps[0].currency) || 'usd';
  for (const r of rows) if (r.state === 'paying' || r.state === 'past_due') { const p = price(r.plan); if (p) mrr += p.interval === 'year' ? p.amount / 12 : p.interval === 'week' ? p.amount * 52 / 12 : p.amount; }
  const weeks = [];
  for (let i = 11; i >= 0; i--) {
    const end = t - i * 7 * 864e5, start = end - 7 * 864e5;
    weeks.push({ start: new Date(start).toISOString().slice(0, 10), signups: rows.filter(r => { const c = Date.parse(r.created); return c >= start && c < end; }).length });
  }
  res.json({
    billing: !!stripe, coaches: rows.filter(r => r.role === 'coach').length, soloAccounts: rows.filter(r => r.role === 'solo').length, clientAccounts: all.length - rows.length, paying: count('paying'), pastDue: count('past_due'), trial: count('trial'), expired: count('expired'), comped: count('comped'),
    new30: rows.filter(r => r.created >= ago(30)).length, new7: rows.filter(r => r.created >= ago(7)).length,
    activeCoaches7: rows.filter(r => (r.lastSaved && r.lastSaved >= ago(7)) || (r.lastSignIn && r.lastSignIn >= ago(7))).length,
    clients: rows.reduce((n, r) => n + r.clients, 0),
    clientCheckins7: db.prepare('SELECT COUNT(*) n FROM submissions WHERE created>=?').get(ago(7)).n,
    mrr: Math.round(mrr), currency: cur, pricesKnown: ps.length === PRICES.length, weeks,
  });
});
app.get('/api/admin/coaches', adminAuth, (req, res) => res.json({ coaches: coachRows() }));
function coachOr404(req, res) { const u = userRow(req.params.id); if (!u) res.status(404).json({ error: 'That coach no longer exists.' }); return u; }
app.post('/api/admin/coaches/:id/comp', adminAuth, json, (req, res) => {
  const u = coachOr404(req, res); if (!u) return;
  db.prepare('UPDATE users SET comped=? WHERE id=?').run(req.body && req.body.on ? 1 : 0, u.id); res.json({ ok: true });
});
app.post('/api/admin/coaches/:id/extend', adminAuth, json, (req, res) => {
  const u = coachOr404(req, res); if (!u) return;
  const days = Math.max(1, Math.min(365, Math.round(+(req.body || {}).days || 0)));
  const from = Math.max(Date.now(), Date.parse(billingOf(u).trialEndsAt || 0) || 0);
  db.prepare('UPDATE users SET trial_until=? WHERE id=?').run(from + days * 864e5, u.id); res.json({ ok: true });
});
app.post('/api/admin/coaches/:id/signout', adminAuth, (req, res) => {
  const u = coachOr404(req, res); if (!u) return;
  db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id); res.json({ ok: true });
});
app.delete('/api/admin/coaches/:id', adminAuth, async (req, res) => {
  const u = coachOr404(req, res); if (!u) return;
  if (str((req.body || {}).confirm || req.query.confirm, 200).toLowerCase() !== u.email) return res.status(400).json({ error: 'Type the coach\'s email exactly to confirm.' });
  try { await deleteUser(u.id); console.log(`Admin ${req.aid} deleted coach ${u.email}`); res.json({ ok: true }); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

/* ---------- coach data ---------- */
app.use(['/api/coach', '/api/uploads'], auth, staff);
const SUB_COLS = 'id, date, weight, value, workouts, note, photo, created';
const cleanSub = r => ({ ...r, weight: r.weight > 0 ? r.weight : null, value: r.value ?? null });
function submissionsFor(uid) {
  const metas = db.prepare('SELECT c.code, m.name, m.unit, m.share FROM codes c LEFT JOIN client_meta m ON m.code=c.code WHERE c.user_id=?').all(uid);
  const q = db.prepare(`SELECT ${SUB_COLS} FROM submissions WHERE code=? ORDER BY date`);
  return metas.map(m => ({ code: m.code, name: m.name || '', unit: m.unit || 'lb', share: !!m.share, checkins: q.all(m.code).map(cleanSub) })).filter(s => s.checkins.length || s.share);
}
function feedFor(uid) {
  return {
    submissions: submissionsFor(uid),
    messages: db.prepare('SELECT m.* FROM messages m JOIN codes c ON c.code=m.code WHERE c.user_id=? ORDER BY m.created').all(uid),
    shares: db.prepare("SELECT s.* FROM shares s JOIN codes c ON c.code=s.code WHERE c.user_id=? AND s.status<>'deleted' ORDER BY s.created").all(uid),
    workoutLogs: db.prepare("SELECT w.* FROM workout_logs w JOIN codes c ON c.code=w.code WHERE c.user_id=? AND w.date>=? ORDER BY w.date").all(uid, new Date(Date.now() - 180 * 864e5).toISOString().slice(0, 10)).map(workoutRow),
    mealLogs: db.prepare("SELECT m.* FROM meal_logs m JOIN codes c ON c.code=m.code WHERE c.user_id=? AND m.date>=? ORDER BY m.date").all(uid, new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10)).map(mealRow),
    photos: db.prepare('SELECT p.* FROM photos p JOIN codes c ON c.code=p.code WHERE c.user_id=? ORDER BY p.created').all(uid),
    requests: pendingFor(uid),
  };
}
function mealRow(r) { let meals = []; try { meals = JSON.parse(r.meals); } catch (e) {} return { ...r, meals: Array.isArray(meals) ? meals : [] }; }
// The meal plan a coach assigned to a client, trimmed to what the client page shows.
function mealPlanFor(uid, client) {
  if (!client || !client.mealPlan) return null;
  const st = db.prepare('SELECT json FROM coach_state WHERE user_id=?').get(uid);
  let plan = null; try { plan = ((JSON.parse(st.json).meals) || []).find(p => p.id === client.mealPlan) || null; } catch (e) {}
  if (!plan) return null;
  const n = v => (typeof v === 'number' && isFinite(v) ? v : null), t = plan.targets || {};
  return {
    name: str(plan.name, 100), notes: str(plan.notes, 2000),
    targets: { kcal: n(t.kcal), protein: n(t.protein), carbs: n(t.carbs), fat: n(t.fat), water: n(t.water) },
    meals: (Array.isArray(plan.meals) ? plan.meals : []).slice(0, 12).map(m => ({ name: str(m.name, 60), time: str(m.time, 20), foods: str(m.foods, 600), kcal: n(m.kcal), protein: n(m.protein) })),
  };
}
// The workout plan a coach assigned to a client, trimmed to what the client page shows.
function workoutPlanFor(uid, client) {
  if (!client || !client.workoutPlan) return null;
  const st = db.prepare('SELECT json FROM coach_state WHERE user_id=?').get(uid);
  let plan = null; try { plan = ((JSON.parse(st.json).workouts) || []).find(p => p.id === client.workoutPlan) || null; } catch (e) {}
  if (!plan) return null;
  return {
    name: str(plan.name, 100), notes: str(plan.notes, 2000),
    days: (Array.isArray(plan.days) ? plan.days : []).slice(0, 7).map(d => ({
      id: str(d.id, 40), dow: Number.isInteger(d.dow) && d.dow >= 0 && d.dow <= 6 ? d.dow : null, title: str(d.title, 60),
      ex: (Array.isArray(d.ex) ? d.ex : []).slice(0, 20).map(x => ({ name: str(x.name, 60), sets: str(x.sets, 10), reps: str(x.reps, 20), weight: str(x.weight, 20), note: str(x.note, 300) })),
    })),
  };
}
function workoutRow(r) { let items = []; try { items = JSON.parse(r.items); } catch (e) {} return { ...r, items: Array.isArray(items) ? items : [] }; }
// The coach's saved record for one client (name, email, phone, goal settings).
function clientRecord(uid, code) {
  const st = db.prepare('SELECT json FROM coach_state WHERE user_id=?').get(uid);
  try { return ((st && JSON.parse(st.json).clients) || []).find(c => c.code === code) || null; } catch (e) { return null; }
}
function ownCode(req, res) {
  const code = (req.body && req.body.code) || req.params.code;
  if (!isCode(code) || !db.prepare('SELECT 1 FROM codes WHERE code=? AND user_id=?').get(code, req.uid)) { res.status(404).json({ error: 'That client link is not active. Save your changes and try again.' }); return null; }
  return code;
}
const isEmail = e => typeof e === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && e.length < 200;
async function notifyClient(uid, code, subject, line) {
  const c = clientRecord(uid, code);
  if (!c || !isEmail(c.email) || EMAIL.provider === 'console' && !process.env.EMAIL_LOG_CLIENTS) return false;
  const st = db.prepare('SELECT json FROM coach_state WHERE user_id=?').get(uid);
  let coach = 'Your coach'; try { coach = (JSON.parse(st.json).brand || {}).name || coach; } catch (e) {}
  const link = `${PUBLIC_URL}/#join-${code}`, first = String(c.name || '').split(' ')[0] || 'there';
  try {
    await sendEmail(c.email, subject.replace('{coach}', coach), `Hi ${first},\n\n${line.replace('{coach}', coach)}\n\nOpen your check-in page: ${link}`,
      `<p>Hi ${escH(first)},</p><p>${escH(line.replace('{coach}', coach))}</p><p><a href="${escH(link)}" style="display:inline-block;background:#2456c7;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:600">Open your check-in page</a></p>`);
    return true;
  } catch (e) { console.error('Client email failed: ' + e.message); return false; }
}
app.get('/api/coach', auth, (req, res) => {
  const r = db.prepare('SELECT json, updated FROM coach_state WHERE user_id=?').get(req.uid);
  const u = ensureCoachIds(req.uid);
  res.json({ state: r ? JSON.parse(r.json) : null, updated: r ? r.updated : null, profile: roleOf(u) === 'coach' ? coachProfile(u) : null, ...feedFor(req.uid) });
});
app.get('/api/coach/submissions', auth, (req, res) => res.json(feedFor(req.uid)));

/* ---------- coach ↔ client: replies, private wins, post approvals, nudges ---------- */
app.post('/api/coach/messages', auth, paid, limit('cmsg', 60, 60e3), json, async (req, res) => {
  const code = ownCode(req, res); if (!code) return;
  const text = str(req.body.text, 2000).trim();
  if (!text) return res.status(400).json({ error: 'Write a message first.' });
  const id = rid(9), checkin = typeof req.body.checkinId === 'string' ? str(req.body.checkinId, 40) : null;
  db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)').run(id, code, 'coach', checkin, text, now(), null);
  const emailed = req.body.notify ? await notifyClient(req.uid, code, 'New message from {coach}', '{coach} replied to your check-in: "' + text.slice(0, 300) + '"') : false;
  res.json({ ok: true, id, emailed });
});
app.post('/api/coach/messages/read', auth, json, (req, res) => {
  const code = ownCode(req, res); if (!code) return;
  db.prepare("UPDATE messages SET read_at=? WHERE code=? AND sender='client' AND read_at IS NULL").run(now(), code);
  res.json({ ok: true });
});
app.post('/api/coach/shares', auth, paid, limit('cshare', 40, 60e3), json, async (req, res) => {
  const code = ownCode(req, res); if (!code) return;
  const b = req.body, kind = b.kind === 'approval' ? 'approval' : 'win';
  if (!isFileUrl(b.image)) return res.status(400).json({ error: 'Upload the image first.' });
  if (!/^(milestone|beforeafter|spotlight|streak)$/.test(b.tpl) || !/^(post|story)$/.test(b.fmt)) return res.status(400).json({ error: 'Bad template.' });
  if (kind === 'approval') db.prepare("UPDATE shares SET status='deleted' WHERE code=? AND kind='approval' AND tpl=? AND status IN ('pending','changes')").run(code, b.tpl);
  const id = rid(9);
  db.prepare('INSERT INTO shares VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id, code, kind, b.tpl, b.fmt, b.image, str(b.caption, 3000), kind === 'approval' ? 'pending' : 'sent', '', now(), null);
  const emailed = await notifyClient(req.uid, code, kind === 'approval' ? '{coach} wants your OK on a post' : '{coach} celebrated your progress',
    kind === 'approval' ? '{coach} made a post about your progress and would like your thumbs up before sharing it.' : '{coach} sent you a win to celebrate your progress.');
  res.json({ ok: true, id, emailed });
});
app.delete('/api/coach/shares/:id', auth, (req, res) => {
  const r = db.prepare("UPDATE shares SET status='deleted' WHERE id=? AND code IN (SELECT code FROM codes WHERE user_id=?)").run(str(req.params.id, 40), req.uid);
  res.json({ ok: !!r.changes });
});
app.post('/api/coach/nudge', auth, paid, limit('nudge', 60, 3600e3), json, async (req, res) => {
  const code = ownCode(req, res); if (!code) return;
  const c = clientRecord(req.uid, code);
  if (!c || !isEmail(c.email)) return res.status(400).json({ error: 'Add this client’s email first (Clients → Goals & contact).' });
  if (EMAIL.provider === 'console') return res.status(400).json({ error: 'Email isn’t set up on the server yet (see README section 3).' });
  const text = str(req.body.text, 1500).trim() || 'Quick reminder that your weekly check-in is due.';
  const ok = await notifyClient(req.uid, code, 'Check-in reminder from {coach}', text);
  ok ? res.json({ ok: true }) : res.status(502).json({ error: 'The email could not be sent. Check the server log.' });
});
app.put('/api/coach', auth, paid, json, (req, res) => {
  const s = req.body && req.body.state;
  if (!s || typeof s !== 'object' || !Array.isArray(s.clients)) return res.status(400).json({ error: 'Bad data.' });
  if (roleOf(userRow(req.uid)) === 'solo' && s.clients.length > 1) return res.status(400).json({ error: 'Solo accounts track one person. Switch to a coach plan to add clients.' });
  const codes = s.clients.map(c => c && c.code).filter(isCode);
  if (codes.length && db.prepare('SELECT code FROM codes WHERE code IN (' + codes.map(() => '?').join(',') + ') AND user_id<>?').all(...codes, req.uid).length) return res.status(409).json({ error: 'Client link clash. Reload and try again.' });
  const t = now();
  db.transaction(() => {
    db.prepare('INSERT INTO coach_state VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET json=excluded.json, updated=excluded.updated').run(req.uid, JSON.stringify(s), t);
    const old = db.prepare('SELECT code FROM codes WHERE user_id=?').all(req.uid).map(r => r.code);
    for (const c of old) if (!codes.includes(c)) db.prepare('DELETE FROM codes WHERE code=?').run(c);
    for (const c of codes) db.prepare('INSERT OR IGNORE INTO codes VALUES(?,?)').run(c, req.uid);
  })();
  res.json({ ok: true, updated: t });
});

/* ---------- progress photos and meal logs (coach side) ---------- */
app.post('/api/coach/photos/seen', auth, json, (req, res) => {
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.slice(0, 500).map(x => str(x, 40)) : [];
  const q = db.prepare('UPDATE photos SET seen=1 WHERE id=? AND code IN (SELECT code FROM codes WHERE user_id=?)');
  db.transaction(() => { for (const id of ids) q.run(id, req.uid); })();
  res.json({ ok: true });
});
app.delete('/api/coach/photos/:id', auth, (req, res) => {
  const r = db.prepare('SELECT p.id, p.url FROM photos p JOIN codes c ON c.code=p.code WHERE p.id=? AND c.user_id=?').get(str(req.params.id, 40), req.uid);
  if (!r) return res.status(404).json({ error: 'Photo not found.' });
  db.prepare('DELETE FROM photos WHERE id=?').run(r.id);
  const name = r.url.replace('/files/', '');
  db.prepare('DELETE FROM files WHERE name=?').run(name); fs.rm(path.join(FILES_DIR, name), () => {});
  res.json({ ok: true });
});

/* ---------- photos ---------- */
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
function saveFile(req, owner) {
  const ext = EXT[req.headers['content-type']];
  if (!ext || !Buffer.isBuffer(req.body) || !req.body.length) return null;
  const name = rid(18) + '.' + ext;
  fs.writeFileSync(path.join(FILES_DIR, name), req.body);
  db.prepare('INSERT INTO files VALUES(?,?,?,?)').run(name, owner.uid || null, owner.code || null, now());
  return '/files/' + name;
}
app.post('/api/uploads', auth, paid, limit('up', 60, 60e3), raw, (req, res) => {
  const url = saveFile(req, { uid: req.uid });
  url ? res.json({ url }) : res.status(400).json({ error: 'Send a JPEG, PNG or WebP image.' });
});
// File names are long random ids; anyone holding the link can view the photo.
app.use('/files', (req, res, next) => { res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'private, max-age=31536000, immutable' }); next(); },
  express.static(FILES_DIR, { index: false, dotfiles: 'deny' }));

/* ---------- find your coach: join links, coach codes, search and join requests ---------- */
const coachState = uid => { const r = db.prepare('SELECT json FROM coach_state WHERE user_id=?').get(uid); try { return r ? JSON.parse(r.json) : {}; } catch (e) { return {}; } };
const slugify = t => String(t || '').toLowerCase().replace(/^@/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/;
const RESERVED = new Set(['admin', 'api', 'app', 'files', 'help', 'join', 'login', 'privacy', 'terms', 'signup', 'support', 'gainboard', 'www']);
// Give a coach their join link name and coach code the first time they need them.
function ensureCoachIds(uid) {
  let u = userRow(uid);
  if (!u || roleOf(u) !== 'coach' || (u.coach_slug && u.coach_code)) return u;
  const b = coachState(uid).brand || {};
  if (!u.coach_slug) {
    let base = slugify(b.handle) || slugify(b.name) || slugify(u.email.split('@')[0]) || 'coach';
    if (base.length < 3 || RESERVED.has(base)) base = (base + '-coach').replace(/^-/, '');
    let slug = base, n = 1;
    while (db.prepare('SELECT 1 FROM users WHERE coach_slug=?').get(slug)) slug = `${base.slice(0, 26)}-${++n}`;
    db.prepare('UPDATE users SET coach_slug=? WHERE id=?').run(slug, uid);
  }
  if (!u.coach_code) {
    const src = String(b.name || '').replace(/\bcoach(ing)?\b/ig, '') || String(b.handle || '') || u.email.split('@')[0];
    const pre = (src.toUpperCase().replace(/[^A-Z]/g, '') + 'COACH').slice(0, 4);
    let code; do { code = `${pre}-${crypto.randomInt(1000, 10000)}`; } while (db.prepare('SELECT 1 FROM users WHERE coach_code=?').get(code));
    db.prepare('UPDATE users SET coach_code=? WHERE id=?').run(code, uid);
  }
  return userRow(uid);
}
const joinLink = slug => `${PUBLIC_URL}/c/${slug}`;
function coachProfile(u) { return { slug: u.coach_slug, code: u.coach_code, listed: !!u.listed, link: joinLink(u.coach_slug) }; }
function coachByKey(key) {
  const k = String(key || '').trim();
  if (!k || k.length > 40) return null;
  return db.prepare("SELECT * FROM users WHERE (coach_slug=? OR coach_code=?) AND COALESCE(role,'coach')='coach'").get(slugify(k), k.toUpperCase()) || null;
}
function coachPublic(u) {
  const b = coachState(u.id).brand || {};
  const fromSlug = String(u.coach_slug || '').replace(/-\d+$/, '').split('-').filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
  return { key: u.coach_slug, avatar: isFileUrl(u.avatar) ? u.avatar : '', bio: str(u.bio, 300), name: str(b.name, 80) || str(u.display_name, 80) || fromSlug || 'Your coach', handle: str(b.handle, 80), color: str(b.color, 7), accent: str(b.accent, 7) };
}
// Public: the join page for one coach, and search across coaches who chose to be listed.
app.get('/api/public/coach/:key', limit('pub', 60, 60e3), (req, res) => {
  const u = coachByKey(req.params.key);
  u && u.coach_slug ? res.json(coachPublic(u)) : res.status(404).json({ error: 'We couldn’t find that coach. Check the code or link with your coach.' });
});
app.get('/api/public/coaches', limit('search', 30, 60e3), (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase().replace(/^@/, '');
  if (q.length < 2) return res.json({ coaches: [] });
  const out = [];
  for (const u of db.prepare("SELECT * FROM users WHERE listed=1 AND coach_slug IS NOT NULL AND COALESCE(role,'coach')='coach'").all()) {
    const c = coachPublic(u);
    if ([c.name, c.handle.replace(/^@/, ''), c.key].some(t => String(t).toLowerCase().includes(q))) out.push(c);
    if (out.length >= 10) break;
  }
  res.json({ coaches: out });
});
app.get('/c/:key', (req, res) => res.redirect(302, '/#coach-' + encodeURIComponent(slugify(req.params.key) || '')));

// Coach side: join link settings and incoming requests.
app.get('/api/coach/profile', auth, (req, res) => {
  const u = ensureCoachIds(req.uid);
  if (roleOf(u) !== 'coach') return res.status(400).json({ error: 'Join links are for coach accounts.' });
  res.json(coachProfile(u));
});
app.put('/api/coach/profile', auth, json, (req, res) => {
  let u = ensureCoachIds(req.uid);
  if (roleOf(u) !== 'coach') return res.status(400).json({ error: 'Join links are for coach accounts.' });
  const b = req.body || {};
  if (b.slug !== undefined) {
    const slug = slugify(b.slug);
    if (!SLUG_RE.test(slug) || RESERVED.has(slug)) return res.status(400).json({ error: 'Use 3 to 30 letters, numbers or dashes for your link name.' });
    if (slug !== u.coach_slug && db.prepare('SELECT 1 FROM users WHERE coach_slug=?').get(slug)) return res.status(409).json({ error: 'That link name is taken. Try another.' });
    db.prepare('UPDATE users SET coach_slug=? WHERE id=?').run(slug, u.id);
  }
  if (b.listed !== undefined) db.prepare('UPDATE users SET listed=? WHERE id=?').run(b.listed ? 1 : 0, u.id);
  res.json(coachProfile(userRow(u.id)));
});
const pendingFor = uid => db.prepare("SELECT r.id, r.name, r.goal, r.note, r.created, u.email FROM join_requests r JOIN users u ON u.id=r.user_id WHERE r.coach_id=? AND r.status='pending' ORDER BY r.created").all(uid);
app.post('/api/coach/requests/:id', auth, json, (req, res, next) => ((req.body || {}).action === 'accept' ? paid(req, res, next) : next()), async (req, res) => {
  const r = db.prepare("SELECT * FROM join_requests WHERE id=? AND coach_id=? AND status='pending'").get(str(req.params.id, 40), req.uid);
  if (!r) return res.status(404).json({ error: 'That request was already handled or withdrawn.' });
  const client = userRow(r.user_id);
  if ((req.body || {}).action === 'decline') {
    db.prepare("UPDATE join_requests SET status='declined', decided=? WHERE id=?").run(now(), r.id);
    return res.json({ ok: true });
  }
  const code = ownCode(req, res); if (!code) return;
  if (db.prepare('SELECT 1 FROM users WHERE client_code=? AND id<>?').get(code, r.user_id)) return res.status(409).json({ error: 'That client link already belongs to another account.' });
  db.transaction(() => {
    db.prepare('UPDATE users SET client_code=? WHERE id=?').run(code, r.user_id);
    db.prepare("UPDATE join_requests SET status='accepted', decided=? WHERE id=?").run(now(), r.id);
  })();
  if (client && EMAIL.provider !== 'console') {
    const coach = coachPublic(userRow(req.uid)).name, link = `${PUBLIC_URL}/#join-${code}`;
    sendEmail(client.email, `${coach} accepted your request`, `Good news: ${coach} added you as a client on ${APP_NAME}.\n\nOpen your check-in page: ${link}`,
      `<p>Good news: ${escH(coach)} added you as a client on ${escH(APP_NAME)}.</p><p><a href="${escH(link)}" style="display:inline-block;background:#2456c7;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:600">Open your check-in page</a></p>`).catch(e => console.error('Accept email failed: ' + e.message));
  }
  res.json({ ok: true });
});

// Client side: ask to join a coach, see where the request stands, or withdraw it.
function clientOnly(req, res) { const u = userRow(req.uid); if (roleOf(u) !== 'client') { res.status(400).json({ error: 'This is for client accounts.' }); return null; } return u; }
function clientStatus(u) {
  const code = u.client_code && db.prepare('SELECT user_id FROM codes WHERE code=?').get(u.client_code) ? u.client_code : null;
  const r = db.prepare("SELECT * FROM join_requests WHERE user_id=? AND status IN ('pending','declined') ORDER BY created DESC LIMIT 1").get(u.id);
  const coach = r && userRow(r.coach_id);
  return { clientCode: code, request: r && coach ? { id: r.id, status: r.status, created: r.created, coach: coachPublic(coach) } : null };
}
app.get('/api/client/status', auth, (req, res) => { const u = clientOnly(req, res); if (u) res.json(clientStatus(u)); });
app.post('/api/client/requests', auth, limit('jreq', 10, 3600e3), json, async (req, res) => {
  const u = clientOnly(req, res); if (!u) return;
  const b = req.body || {}, coach = coachByKey(b.coach), name = str(b.name, 80).trim();
  if (!coach) return res.status(404).json({ error: 'We couldn’t find that coach. Check the code or link with your coach.' });
  if (!name) return res.status(400).json({ error: 'Add your name so your coach knows who you are.' });
  const cur = u.client_code && db.prepare('SELECT user_id FROM codes WHERE code=?').get(u.client_code);
  if (cur && cur.user_id === coach.id) return res.status(409).json({ error: 'You’re already connected to this coach.' });
  db.prepare("UPDATE join_requests SET status='withdrawn', decided=? WHERE user_id=? AND status IN ('pending','declined')").run(now(), u.id);
  const id = rid(9);
  db.prepare('INSERT INTO join_requests(id, coach_id, user_id, name, goal, note, status, created) VALUES(?,?,?,?,?,?,?,?)').run(id, coach.id, u.id, name, str(b.goal, 120), str(b.note, 600), 'pending', now());
  if (EMAIL.provider !== 'console') {
    const link = `${PUBLIC_URL}/#inbox`;
    sendEmail(coach.email, `New client request from ${name}`, `${name} (${u.email}) asked to join you on ${APP_NAME}.${b.goal ? `\nGoal: ${str(b.goal, 120)}` : ''}\n\nAccept or decline in your Inbox: ${link}`,
      `<p><b>${escH(name)}</b> (${escH(u.email)}) asked to join you on ${escH(APP_NAME)}.</p>${b.goal ? `<p>Goal: ${escH(str(b.goal, 120))}</p>` : ''}<p><a href="${escH(link)}" style="display:inline-block;background:#2456c7;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:600">Open your Inbox</a></p>`).catch(e => console.error('Request email failed: ' + e.message));
  }
  res.json(clientStatus(userRow(u.id)));
});
app.delete('/api/client/requests/:id', auth, (req, res) => {
  const u = clientOnly(req, res); if (!u) return;
  db.prepare("UPDATE join_requests SET status='withdrawn', decided=? WHERE id=? AND user_id=? AND status IN ('pending','declined')").run(now(), str(req.params.id, 40), u.id);
  res.json(clientStatus(userRow(u.id)));
});

/* ---------- client check-in links (no account needed) ---------- */
function joinCtx(req, res) {
  const code = req.params.code;
  const row = isCode(code) && db.prepare('SELECT user_id FROM codes WHERE code=?').get(code);
  if (!row) { res.status(404).json({ error: 'This check-in link is not active. Ask your coach for a new one.' }); return null; }
  return { code, uid: row.user_id };
}
app.get('/api/join/:code', limit('join', 120, 60e3), (req, res) => {
  const c = joinCtx(req, res); if (!c) return;
  const st = db.prepare('SELECT json FROM coach_state WHERE user_id=?').get(c.uid);
  const s = st ? JSON.parse(st.json) : {};
  const b = s.brand || {};
  const client = (s.clients || []).find(x => x.code === c.code) || {};
  const m = db.prepare('SELECT name, unit, share FROM client_meta WHERE code=?').get(c.code) || {};
  const w = client.win || {};
  const track = w.kind === 'metric' && w.label ? { label: str(w.label, 60), unit: str(w.unit, 20) } : null;
  db.prepare("UPDATE shares SET status='seen', responded=? WHERE code=? AND kind='win' AND status='sent'").run(now(), c.code);
  res.json({
    brand: { name: str(b.name, 80), handle: str(b.handle, 80), color: str(b.color, 7), accent: str(b.accent, 7) },
    me: { name: m.name || client.name || '', unit: m.unit || client.unit || 'lb', share: !!m.share, track },
    checkins: db.prepare(`SELECT ${SUB_COLS} FROM submissions WHERE code=? ORDER BY date`).all(c.code).map(cleanSub),
    messages: db.prepare('SELECT id, sender, checkin_id, text, created FROM messages WHERE code=? ORDER BY created').all(c.code),
    shares: db.prepare("SELECT id, kind, tpl, fmt, image, caption, status, note, created FROM shares WHERE code=? AND status<>'deleted' ORDER BY created DESC LIMIT 30").all(c.code),
    mealPlan: mealPlanFor(c.uid, client),
    workoutPlan: workoutPlanFor(c.uid, client),
    workoutLogs: db.prepare('SELECT id, date, day_id, title, items, note FROM workout_logs WHERE code=? ORDER BY date DESC LIMIT 120').all(c.code).map(workoutRow),
    mealLogs: db.prepare('SELECT id, date, adherence, meals, kcal, protein, note FROM meal_logs WHERE code=? ORDER BY date DESC LIMIT 60').all(c.code).map(mealRow),
    photos: db.prepare('SELECT id, url, pose, note, created FROM photos WHERE code=? ORDER BY created DESC LIMIT 200').all(c.code),
  });
});
app.post('/api/join/:code/photo', limit('up', 30, 60e3), raw, (req, res) => {
  const c = joinCtx(req, res); if (!c) return;
  const url = saveFile(req, { code: c.code });
  url ? res.json({ url }) : res.status(400).json({ error: 'Send a JPEG, PNG or WebP image.' });
});
app.post('/api/join/:code/checkins', limit('join', 30, 60e3), json, (req, res) => {
  const c = joinCtx(req, res); if (!c) return;
  const b = req.body || {}, w = +b.weight || 0, v = b.value === '' || b.value == null ? null : +b.value;
  if (!isDate(b.date) || w < 0 || w >= 2000 || (v !== null && !isFinite(v)) || (!(w > 0) && v === null)) return res.status(400).json({ error: 'Check the date and the numbers you entered.' });
  const photo = isFileUrl(b.photo) ? b.photo : '';
  db.prepare('INSERT INTO client_meta VALUES(?,?,?,?) ON CONFLICT(code) DO UPDATE SET name=excluded.name, unit=excluded.unit, share=excluded.share')
    .run(c.code, str(b.name, 80), b.unit === 'kg' ? 'kg' : 'lb', b.share ? 1 : 0);
  const id = rid(9);
  db.prepare('INSERT INTO submissions(id, code, date, weight, workouts, note, photo, created, value) VALUES(?,?,?,?,?,?,?,?,?)').run(id, c.code, b.date, w, Math.max(0, Math.min(14, +b.workouts || 0)), str(b.note, 600), photo, now(), v);
  res.json({ ok: true, id });
});
app.post('/api/join/:code/messages', limit('join', 30, 60e3), json, (req, res) => {
  const c = joinCtx(req, res); if (!c) return;
  const text = str((req.body || {}).text, 2000).trim();
  if (!text) return res.status(400).json({ error: 'Write a message first.' });
  const id = rid(9), t = now();
  db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)').run(id, c.code, 'client', null, text, t, null);
  res.json({ ok: true, id, created: t });
});
app.post('/api/join/:code/shares/:id', limit('join', 30, 60e3), json, (req, res) => {
  const c = joinCtx(req, res); if (!c) return;
  const action = (req.body || {}).action;
  if (!/^(approve|changes)$/.test(action)) return res.status(400).json({ error: 'Pick approve or request changes.' });
  const r = db.prepare("UPDATE shares SET status=?, note=?, responded=? WHERE id=? AND code=? AND kind='approval' AND status<>'deleted'")
    .run(action === 'approve' ? 'approved' : 'changes', str((req.body || {}).note, 600), now(), str(req.params.id, 40), c.code);
  r.changes ? res.json({ ok: true }) : res.status(404).json({ error: 'That post is no longer waiting for you.' });
});
app.post('/api/join/:code/meals', limit('join', 60, 60e3), json, (req, res) => {
  const c = joinCtx(req, res); if (!c) return;
  const b = req.body || {}, n = v => (v === '' || v == null || !isFinite(+v) || +v < 0 ? null : Math.min(+v, 20000));
  if (!isDate(b.date)) return res.status(400).json({ error: 'Pick a day.' });
  if (!/^(on|mostly|off)$/.test(b.adherence)) return res.status(400).json({ error: 'Choose how the day went.' });
  const meals = JSON.stringify((Array.isArray(b.meals) ? b.meals : []).slice(0, 12).map(x => str(x, 60)));
  const t = now();
  db.prepare(`INSERT INTO meal_logs VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(code, date) DO UPDATE SET adherence=excluded.adherence, meals=excluded.meals, kcal=excluded.kcal, protein=excluded.protein, note=excluded.note, updated=excluded.updated`)
    .run(rid(9), c.code, b.date, b.adherence, meals, n(b.kcal), n(b.protein), str(b.note, 600), t, t);
  res.json({ ok: true });
});
// A client logs one day's workout: which exercises they did and the weight they used.
app.post('/api/join/:code/workouts', limit('join', 60, 60e3), json, (req, res) => {
  const c = joinCtx(req, res); if (!c) return;
  const b = req.body || {};
  if (!isDate(b.date)) return res.status(400).json({ error: 'Pick a day.' });
  const items = (Array.isArray(b.items) ? b.items : []).slice(0, 20).map(x => {
    const w = x && x.weight !== '' && x.weight != null && isFinite(+x.weight) && +x.weight >= 0 ? Math.min(+x.weight, 5000) : null;
    return { name: str(x && x.name, 60), done: !!(x && x.done), weight: w };
  }).filter(x => x.name);
  const t = now();
  if (!items.some(x => x.done) && !str(b.note, 600)) { db.prepare('DELETE FROM workout_logs WHERE code=? AND date=?').run(c.code, b.date); return res.json({ ok: true, cleared: true }); }
  db.prepare(`INSERT INTO workout_logs VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(code, date) DO UPDATE SET day_id=excluded.day_id, title=excluded.title, items=excluded.items, note=excluded.note, updated=excluded.updated`)
    .run(rid(9), c.code, b.date, str(b.dayId, 40), str(b.title, 60), JSON.stringify(items), str(b.note, 600), t, t);
  res.json({ ok: true });
});
app.post('/api/join/:code/photos', limit('join', 30, 60e3), json, (req, res) => {
  const c = joinCtx(req, res); if (!c) return;
  const b = req.body || {};
  if (!isFileUrl(b.url) || !db.prepare('SELECT 1 FROM files WHERE name=? AND code=?').get(b.url.replace('/files/', ''), c.code)) return res.status(400).json({ error: 'Upload the photo first.' });
  const id = rid(9), t = now();
  db.prepare('INSERT INTO photos VALUES(?,?,?,?,?,?,0)').run(id, c.code, b.url, str(b.pose, 20), str(b.note, 200), t);
  res.json({ ok: true, id, created: t });
});
app.delete('/api/join/:code/photos/:id', limit('join', 30, 60e3), (req, res) => {
  const c = joinCtx(req, res); if (!c) return;
  const r = db.prepare('SELECT id, url FROM photos WHERE id=? AND code=?').get(str(req.params.id, 40), c.code);
  if (!r) return res.status(404).json({ error: 'Photo not found.' });
  db.prepare('DELETE FROM photos WHERE id=?').run(r.id);
  const name = r.url.replace('/files/', ''); db.prepare('DELETE FROM files WHERE name=?').run(name); fs.rm(path.join(FILES_DIR, name), () => {});
  res.json({ ok: true });
});
app.post('/api/join/:code/consent', limit('join', 30, 60e3), json, (req, res) => {
  const c = joinCtx(req, res); if (!c) return;
  db.prepare('INSERT INTO client_meta(code, share) VALUES(?,?) ON CONFLICT(code) DO UPDATE SET share=excluded.share').run(c.code, req.body && req.body.share ? 1 : 0);
  res.json({ ok: true });
});

/* ---------- legal pages: filled in from .env so updates never overwrite your details ---------- */
const LEGAL_REQUIRED = ['LEGAL_NAME', 'LEGAL_ADDRESS', 'CONTACT_EMAIL', 'LEGAL_STATE'];
function legalValues() {
  const e = process.env;
  return {
    LEGAL_NAME: e.LEGAL_NAME, LEGAL_ADDRESS: e.LEGAL_ADDRESS, CONTACT_EMAIL: e.CONTACT_EMAIL, LEGAL_STATE: e.LEGAL_STATE,
    POLICY_DATE: e.POLICY_DATE || 'December 6, 2026',
    HOSTING_PROVIDER: e.HOSTING_PROVIDER || 'DreamHost',
    HOSTING_REGION: e.HOSTING_REGION || 'the United States',
    EMAIL_SERVICE: e.EMAIL_SERVICE || ({ resend: 'Resend', postmark: 'Postmark' }[EMAIL.provider] || 'our email provider'),
    BACKUP_DAYS: e.BACKUP_DAYS || '30',
    MIN_AGE: e.MIN_AGE || '16',
    REFUND_POLICY: e.REFUND_POLICY || 'Payments are non-refundable, except where required by law. If something went wrong, contact us and we will review your request.',
  };
}
for (const page of ['privacy', 'terms']) {
  app.get([`/${page}.html`, `/${page}`], (req, res, next) => {
    let html; try { html = fs.readFileSync(path.join(WEB_DIR, page + '.html'), 'utf8'); } catch (e) { return next(); }
    const v = legalValues(), missing = LEGAL_REQUIRED.filter(k => !v[k]);
    html = html.replace('{{MISSING_NOTE}}', missing.length ? `<p class="note">Site owner: add ${missing.join(', ')} to the server’s .env file and restart to complete this page.</p>` : '')
      .replace(/\{\{([A-Z_]+)\}\}/g, (m, k) => v[k] ? escH(v[k]) : `<mark>[${k}]</mark>`);
    res.set('Cache-Control', 'no-cache').type('html').send(html);
  });
}

/* ---------- web app ---------- */
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.use(express.static(WEB_DIR, { index: 'index.html', extensions: ['html'] }));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((err, req, res, next) => { console.error(err); res.status(err.status || 500).json({ error: err.status === 413 ? 'That file is too large.' : 'Something went wrong.' }); });

app.listen(PORT, () => console.log(`Gainboard running on http://localhost:${PORT}  (data in ${DATA_DIR})`));
