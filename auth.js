// ──────────────────────────────────────────────────────────────────────────────
// Accounts backend (Phase 3b, part 1). Signup, email verification, login, logout,
// password reset, and a 30-day trial clock. No UI and no AI gating in this step —
// the free comparison tool stays public and login-free.
//
// Design notes:
//  - If DATABASE_URL is missing or the DB is unreachable, the app still starts and
//    serves the free tool; every auth endpoint returns 503.
//  - Passwords: Node crypto.scrypt, 16-byte random salt, constant-time compare.
//  - Sessions: 32-byte random token; only its SHA-256 hash is stored.
//  - Email/reset tokens: 32-byte random; only the SHA-256 hash is stored; single use.
//  - We never log passwords, raw tokens, or full email addresses.
//  - Parameterized queries only.
// ──────────────────────────────────────────────────────────────────────────────
const crypto = require('crypto')
const { Pool } = require('pg')

let pool = null
let dbReady = false
let recordEvent = () => {} // wired from server.js in mountAuth()
// Caps/trial length, supplied by server.js (which owns the constants) via mountAuth().
let CFG = { trialDays: 30, trialAiCap: 100, paidMonthlyCap: 1000 }

// ── Tunables ────────────────────────────────────────────────────────────────
const COOKIE = 'cc_session'
const SESSION_DAYS = 30
const VERIFY_HOURS = 24
const RESET_HOURS = 1
const MIN_PW = 12
const MAX_PW = 128
const MAX_EMAIL = 254
const MAX_TOKEN = 200
const APP_URL = (process.env.APP_URL || 'https://app.contractscompare.com')
  .replace(/\/+$/, '')
const EMAIL_FROM = 'ContractsCompare <noreply@contractscompare.com>'
const isProd = process.env.NODE_ENV === 'production' ||
  !!process.env.RAILWAY_ENVIRONMENT_NAME ||
  !!process.env.RAILWAY_ENVIRONMENT
// Test-only: when explicitly enabled in a dev/test environment, signup/forgot
// responses include the raw token so scripts/test-auth.js can exercise verify/reset
// without reading email. Fail-safe: this requires NODE_ENV to be explicitly
// 'development' or 'test' AND no Railway env present, so it is IMPOSSIBLE in
// production — including when NODE_ENV is unset (which is treated as production).
const TEST_MODE = process.env.AUTH_TEST_MODE === '1' &&
  (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') &&
  !process.env.RAILWAY_ENVIRONMENT && !process.env.RAILWAY_ENVIRONMENT_NAME

const MIGRATION_SQL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  email_verified_at timestamptz,
  trial_ends_at timestamptz,
  plan text DEFAULT 'trial',
  ai_uses_total int DEFAULT 0,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz,
  created_at timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS email_tokens (
  token_hash text PRIMARY KEY,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  purpose text,
  expires_at timestamptz,
  used_at timestamptz
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_uses_month int DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_month_start timestamptz;
-- Stripe billing (test mode). No card data is ever stored — only Stripe IDs and
-- the derived subscription state. plan stays the access tier (trial|paid|expired);
-- subscription_status holds the granular Stripe state for display.
ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_subscription_id text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_status text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_tier text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS current_period_end timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_founding boolean DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_users_stripe_customer ON users(stripe_customer_id);
CREATE INDEX IF NOT EXISTS idx_users_stripe_subscription ON users(stripe_subscription_id);
-- Webhook idempotency: every processed Stripe event id is recorded once.
CREATE TABLE IF NOT EXISTS stripe_events (
  event_id text PRIMARY KEY,
  type text,
  received_at timestamptz DEFAULT now()
);
-- Billing email de-duplication (trial reminders, payment failed). kind encodes the
-- dedup key (e.g. 'payment_failed:<period>') so each notice is sent at most once.
CREATE TABLE IF NOT EXISTS billing_emails (
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  kind text,
  sent_at timestamptz DEFAULT now(),
  PRIMARY KEY (user_id, kind)
);
`

// ── Crypto helpers ───────────────────────────────────────────────────────────
function sha256hex(s){
  return crypto.createHash('sha256').update(String(s)).digest('hex')
}
function randomToken(){
  return crypto.randomBytes(32).toString('hex')
}
// scrypt hash encoded as "scrypt$<saltHex>$<keyHex>"
function hashPassword(password){
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16)
    crypto.scrypt(password, salt, 64, (err, dk) => {
      if(err) return reject(err)
      resolve('scrypt$' + salt.toString('hex') + '$' + dk.toString('hex'))
    })
  })
}
function verifyPassword(password, stored){
  return new Promise((resolve) => {
    try {
      const parts = String(stored || '').split('$')
      if(parts.length !== 3 || parts[0] !== 'scrypt') return resolve(false)
      const salt = Buffer.from(parts[1], 'hex')
      const expected = Buffer.from(parts[2], 'hex')
      crypto.scrypt(password, salt, expected.length, (err, dk) => {
        if(err) return resolve(false)
        try { resolve(crypto.timingSafeEqual(dk, expected)) }
        catch(e) { resolve(false) }
      })
    } catch(e) { resolve(false) }
  })
}
// A valid-format dummy hash used to equalize login timing when the user is absent.
const DUMMY_SALT = crypto.randomBytes(16)
const DUMMY_HASH = 'scrypt$' + DUMMY_SALT.toString('hex') + '$' +
  crypto.scryptSync(crypto.randomBytes(16).toString('hex'), DUMMY_SALT, 64).toString('hex')

// ── Input helpers ──────────────────────────────────────────────────────────
function cleanEmail(v){
  return typeof v === 'string'
    ? v.trim().toLowerCase().slice(0, MAX_EMAIL) : ''
}
function validEmail(e){
  return !!e && e.length <= MAX_EMAIL && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)
}
function validPassword(p){
  return typeof p === 'string' && p.length >= MIN_PW && p.length <= MAX_PW
}
// A practical curated subset of common/weak passwords that are still >= 12 chars
// (shorter classics like "password" are already blocked by MIN_PW). Lowercased.
const COMMON_PASSWORDS = new Set([
  '123456789012', '1234567890123', '12345678901234', '123456789012345',
  'password1234', 'password12345', 'passwordpassword', 'passw0rd1234',
  'qwertyuiop12', 'qwertyuiop123', 'qwerty123456', 'qwerty1234567',
  '1q2w3e4r5t6y', '1qaz2wsx3edc', 'qazwsxedcrfv', 'zxcvbnm12345',
  'abcdefghijkl', 'abcd1234abcd', '111111111111', '000000000000',
  'aaaaaaaaaaaa', '123123123123', 'iloveyou1234', 'letmein12345',
  'welcome12345', 'welcome123456', 'monkey123456', 'dragon123456',
  'football1234', 'baseball1234', 'superman1234', 'batman123456',
  'trustno11234', 'sunshine1234', 'princess1234', 'changeme1234',
  'changeme123456', 'secret123456', 'admin1234567', 'administrator',
  'contractscompare', 'password1234!', 'p@ssw0rd1234', 'qwertyuiopas'
])
// Returns an error string if the password is unacceptable, else null.
function passwordProblem(password, email){
  if(typeof password !== 'string' || password.length < MIN_PW || password.length > MAX_PW){
    return 'Password must be 12 to 128 characters.'
  }
  const lower = password.toLowerCase()
  if(email && lower === String(email).toLowerCase()){
    return 'Password must not be the same as your email.'
  }
  if(COMMON_PASSWORDS.has(lower)){
    return 'That password is too common. Please choose a stronger one.'
  }
  return null
}

// Per-account login throttle (in memory). Slows — never hard-locks — repeated
// failures for a single account so brute force is throttled WITHOUT letting an
// attacker lock a victim out (a correct password still succeeds immediately and
// clears the counter). Keyed by a salted hash; emails are never stored or logged.
let loginFails = new Map() // emailHash -> { count, resetAt }
const FAIL_SALT = crypto.randomBytes(16).toString('hex')
function failKey(email){
  return crypto.createHash('sha256').update(FAIL_SALT + '|' + (email || '')).digest('hex')
}
function sleep(ms){ return new Promise((r) => setTimeout(r, ms)) }
function noteLoginFail(key){
  const now = Date.now()
  let rec = loginFails.get(key)
  if(!rec || now > rec.resetAt) rec = { count: 0, resetAt: now + 3600000 }
  rec.count += 1
  loginFails.set(key, rec)
  if(loginFails.size > 50000) loginFails.clear() // memory DoS backstop
}
function loginFailDelay(key){
  const rec = loginFails.get(key)
  if(!rec || Date.now() > rec.resetAt || rec.count <= 10) return 0
  return Math.min((rec.count - 10) * 500, 4000) // escalating, capped at 4s
}
// Per-account verification-resend cap (in memory): at most 3 resends per hour for a
// single account, so the mailbox can't be flooded. Keyed by the same salted hash as
// the login throttle; emails are never stored or logged. Returns true if allowed.
let resendHits = new Map() // emailHash -> { count, resetAt }
function allowResend(key){
  const now = Date.now()
  let rec = resendHits.get(key)
  if(!rec || now > rec.resetAt) rec = { count: 0, resetAt: now + 3600000 }
  if(rec.count >= 3){ resendHits.set(key, rec); return false }
  rec.count += 1
  resendHits.set(key, rec)
  if(resendHits.size > 50000) resendHits.clear() // memory DoS backstop
  return true
}
function cleanToken(v){
  return typeof v === 'string' ? v.trim().slice(0, MAX_TOKEN) : ''
}
function getCookie(req, name){
  const h = req.headers.cookie
  if(!h) return null
  for(const part of h.split(';')){
    const i = part.indexOf('=')
    if(i === -1) continue
    if(part.slice(0, i).trim() === name){
      return decodeURIComponent(part.slice(i + 1).trim())
    }
  }
  return null
}

// ── Email (Resend REST API) ──────────────────────────────────────────────────
async function sendEmail(to, subject, html, text){
  const key = process.env.RESEND_API_KEY
  if(!key){
    console.error('[auth] RESEND_API_KEY not set — cannot send email')
    return false
  }
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ from: EMAIL_FROM, to: [to], subject, html, text })
    })
    const j = await r.json().catch(() => ({}))
    if(!r.ok || (j && j.error)){
      // Counted, non-sensitive: HTTP status ONLY — never the recipient, token, or
      // the provider's message (which can echo the address).
      console.error('[auth] email_send_error status=' + r.status)
      recordEvent('email_send_error')
      return false
    }
    return true
  } catch(e) {
    // Network/exception before any HTTP status — record with status 0.
    console.error('[auth] email_send_error status=0')
    recordEvent('email_send_error')
    return false
  }
}
function emailShell(title, intro, buttonLabel, link){
  const html = '<!DOCTYPE html><html><body style="margin:0;background:#f4f6f9;' +
    'font-family:Arial,Helvetica,sans-serif;color:#333;padding:24px">' +
    '<div style="max-width:520px;margin:0 auto;background:#fff;border-radius:10px;' +
    'padding:32px;border:1px solid #e3e8ef">' +
    '<h1 style="color:#0B1F3A;font-size:20px;margin:0 0 16px">' + title + '</h1>' +
    '<p style="font-size:14px;line-height:1.6;margin:0 0 20px">' + intro + '</p>' +
    '<p style="margin:0 0 24px"><a href="' + link + '" ' +
    'style="display:inline-block;background:#0B1F3A;color:#fff;text-decoration:none;' +
    'font-weight:600;font-size:14px;padding:12px 22px;border-radius:6px">' +
    buttonLabel + '</a></p>' +
    '<p style="font-size:12px;color:#666;line-height:1.6;margin:0">' +
    'If the button does not work, copy and paste this link into your browser:<br>' +
    '<span style="color:#0B1F3A;word-break:break-all">' + link + '</span></p>' +
    '<p style="font-size:12px;color:#999;margin:24px 0 0">' +
    'If you did not request this, you can safely ignore this email.</p>' +
    '</div></body></html>'
  const text = title + '\n\n' + intro.replace(/<[^>]*>/g, '') + '\n\n' +
    buttonLabel + ': ' + link + '\n\n' +
    'If you did not request this, you can safely ignore this email.'
  return { html, text }
}
async function sendVerifyEmail(to, token){
  const link = APP_URL + '/?verify=' + token
  const { html, text } = emailShell(
    'Confirm your email',
    'Welcome to ContractsCompare. Confirm your email address to start your ' +
      '30-day trial.',
    'Verify email', link)
  return sendEmail(to, 'Confirm your ContractsCompare email', html, text)
}
async function sendResetEmail(to, token){
  const link = APP_URL + '/?reset=' + token
  const { html, text } = emailShell(
    'Reset your password',
    'We received a request to reset your ContractsCompare password. This link ' +
      'expires in one hour.',
    'Reset password', link)
  return sendEmail(to, 'Reset your ContractsCompare password', html, text)
}

// ── Session helpers ──────────────────────────────────────────────────────────
async function createSession(userId, res){
  const token = randomToken()
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000)
  await pool.query(
    'INSERT INTO sessions(token_hash, user_id, expires_at) VALUES($1,$2,$3)',
    [sha256hex(token), userId, expires])
  res.cookie(COOKIE, token, {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_DAYS * 86400000
  })
}
async function currentUser(req){
  const token = getCookie(req, COOKIE)
  if(!token) return null
  const r = await pool.query(
    'SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id ' +
    'WHERE s.token_hash = $1 AND s.expires_at > now()',
    [sha256hex(token)])
  return r.rows[0] || null
}

// ── Route handlers ───────────────────────────────────────────────────────────
async function signupHandler(req, res){
  const email = cleanEmail(req.body && req.body.email)
  const password = (req.body && typeof req.body.password === 'string')
    ? req.body.password : ''
  // Generic response used both for success and for "already registered" so the
  // endpoint never reveals whether an account exists.
  const generic = () => {
    const out = {
      ok: true,
      message: 'If that email can be registered, a verification link has been sent.'
    }
    return out
  }
  if(!validEmail(email)){
    return res.status(400).json({ ok: false, error: 'Enter a valid email address.' })
  }
  const pwErr = passwordProblem(password, email)
  if(pwErr){
    return res.status(400).json({ ok: false, error: pwErr })
  }
  try {
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email])
    if(existing.rows.length){
      // Equalize timing with the create path (which runs scrypt) so an existing
      // account can't be distinguished by how long the response takes.
      await verifyPassword(password, DUMMY_HASH)
      recordEvent('signup')
      return res.json(generic())
    }
    const ph = await hashPassword(password)
    let userId
    try {
      const ins = await pool.query(
        'INSERT INTO users(email, password_hash, plan) VALUES($1,$2,$3) RETURNING id',
        [email, ph, 'trial'])
      userId = ins.rows[0].id
    } catch(e) {
      // Unique violation on a concurrent signup → treat as "already registered".
      if(e && e.code === '23505'){ recordEvent('signup'); return res.json(generic()) }
      throw e
    }
    const token = randomToken()
    await pool.query(
      'INSERT INTO email_tokens(token_hash, user_id, purpose, expires_at) ' +
      'VALUES($1,$2,$3,$4)',
      [sha256hex(token), userId, 'verify',
       new Date(Date.now() + VERIFY_HOURS * 3600000)])
    // Fire-and-forget the email so response timing doesn't depend on mail latency
    // (another enumeration signal). Errors are logged inside sendEmail.
    sendVerifyEmail(email, token).catch(() => {})
    recordEvent('signup')
    const out = generic()
    if(TEST_MODE) out._token = token
    return res.json(out)
  } catch(e) {
    console.error('[auth] signup error:', e.message)
    return res.status(500).json({ ok: false, error: 'Something went wrong. Please try again.' })
  }
}

async function verifyHandler(req, res){
  const token = cleanToken(req.body && req.body.token)
  const bad = () => res.status(400).json({ ok: false, error: 'Invalid or expired link.' })
  if(!token) return bad()
  try {
    const th = sha256hex(token)
    // Atomic single-use: only the first caller to flip used_at (while unused and
    // unexpired) proceeds — this makes verify un-replayable even under a race.
    const con = await pool.query(
      'UPDATE email_tokens SET used_at = now() WHERE token_hash = $1 AND purpose = $2 ' +
      'AND used_at IS NULL AND expires_at > now() RETURNING user_id',
      [th, 'verify'])
    if(!con.rows.length) return bad()
    const userId = con.rows[0].user_id
    await pool.query(
      'UPDATE users SET email_verified_at = now(), ' +
      'trial_ends_at = now() + make_interval(days => $2) WHERE id = $1',
      [userId, CFG.trialDays])
    await createSession(userId, res)
    recordEvent('email_verified')
    return res.json({ ok: true })
  } catch(e) {
    console.error('[auth] verify error:', e.message)
    return res.status(500).json({ ok: false, error: 'Something went wrong. Please try again.' })
  }
}

async function loginHandler(req, res){
  const email = cleanEmail(req.body && req.body.email)
  const password = (req.body && typeof req.body.password === 'string')
    ? req.body.password : ''
  // Keyed on the attempted email (known or not) so throttling never reveals existence.
  const key = failKey(email)
  // Generic failure, with an escalating per-account delay once past the threshold.
  const fail = async () => {
    noteLoginFail(key)
    const d = loginFailDelay(key)
    if(d) await sleep(d)
    return res.status(401).json({ ok: false, error: 'Invalid email or password.' })
  }
  try {
    // Pre-throttle: if this account is already over the failure threshold, pay the
    // delay up front too, so sustained brute force stays slow.
    const pre = loginFailDelay(key)
    if(pre) await sleep(pre)

    if(!email || !password){
      await verifyPassword(password || '', DUMMY_HASH) // equalize timing
      return fail()
    }
    const r = await pool.query('SELECT * FROM users WHERE email = $1', [email])
    const user = r.rows[0]
    if(!user){
      await verifyPassword(password, DUMMY_HASH) // equalize timing for unknown user
      return fail()
    }
    const okPw = await verifyPassword(password, user.password_hash)
    if(!okPw) return fail()
    if(!user.email_verified_at){
      // Correct password but unverified: a distinct, actionable response (not the
      // generic 401). Clear the throttle — a correct password is not a brute-force
      // signal — and emit a counted, non-sensitive marker.
      loginFails.delete(key)
      console.log('[auth] unverified_login')
      recordEvent('unverified_login')
      return res.status(403).json({
        ok: false, code: 'email_unverified',
        error: 'Please verify your email. Check your inbox and spam folder.'
      })
    }
    loginFails.delete(key) // success clears the throttle (no lockout)
    await createSession(user.id, res) // rotate: issue a fresh session token
    recordEvent('login')
    return res.json({ ok: true })
  } catch(e) {
    console.error('[auth] login error:', e.message)
    return fail()
  }
}

async function logoutHandler(req, res){
  try {
    const token = getCookie(req, COOKIE)
    if(token){
      await pool.query('DELETE FROM sessions WHERE token_hash = $1', [sha256hex(token)])
    }
  } catch(e) {
    console.error('[auth] logout error:', e.message)
  }
  res.clearCookie(COOKIE, { path: '/' })
  return res.json({ ok: true })
}

async function meHandler(req, res){
  try {
    const user = await currentUser(req)
    if(!user) return res.status(401).json({ ok: false, error: 'Not authenticated.' })
    const daysLeft = user.trial_ends_at
      ? Math.max(0, Math.ceil(
          (new Date(user.trial_ends_at).getTime() - Date.now()) / 86400000))
      : null
    return res.json({
      email: user.email,
      plan: user.plan,
      trial_ends_at: user.trial_ends_at,
      days_left: daysLeft,
      ai_uses_total: user.ai_uses_total,
      ai_cap: CFG.trialAiCap,
      monthly_cap: CFG.paidMonthlyCap,
      ai_uses_month: paidMonthUsage(user),
      // Billing (no card data) — granular Stripe state for the My Account UI.
      subscription_status: user.subscription_status || null,
      plan_tier: user.plan_tier || null,
      current_period_end: user.current_period_end || null,
      is_founding: !!user.is_founding,
      has_stripe_customer: !!user.stripe_customer_id,
      // "Manage billing" is gated on an actual subscription, not merely a customer —
      // a failed/abandoned checkout can create a customer with no subscription.
      has_subscription: !!user.stripe_subscription_id
    })
  } catch(e) {
    console.error('[auth] me error:', e.message)
    return res.status(500).json({ ok: false, error: 'Something went wrong.' })
  }
}

async function forgotHandler(req, res){
  const email = cleanEmail(req.body && req.body.email)
  // Always 200 so the endpoint never reveals whether the account exists.
  const generic = () => {
    const out = { ok: true, message: 'If that account exists, a reset link has been sent.' }
    return out
  }
  try {
    if(!validEmail(email)) return res.json(generic())
    const r = await pool.query('SELECT id FROM users WHERE email = $1', [email])
    const user = r.rows[0]
    const out = generic()
    if(user){
      const token = randomToken()
      await pool.query(
        'INSERT INTO email_tokens(token_hash, user_id, purpose, expires_at) ' +
        'VALUES($1,$2,$3,$4)',
        [sha256hex(token), user.id, 'reset',
         new Date(Date.now() + RESET_HOURS * 3600000)])
      // Fire-and-forget so the response time doesn't depend on mail latency.
      sendResetEmail(email, token).catch(() => {})
      if(TEST_MODE) out._token = token
    }
    return res.json(out)
  } catch(e) {
    console.error('[auth] forgot error:', e.message)
    return res.json(generic())
  }
}

async function resetHandler(req, res){
  const token = cleanToken(req.body && req.body.token)
  const password = (req.body && typeof req.body.password === 'string')
    ? req.body.password : ''
  if(!token){
    return res.status(400).json({ ok: false, error: 'Invalid or expired link.' })
  }
  // Length / common-password check up front, so a weak password doesn't burn the token.
  const pwErr0 = passwordProblem(password, null)
  if(pwErr0) return res.status(400).json({ ok: false, error: pwErr0 })
  try {
    const th = sha256hex(token)
    // Look up the token + the owner's email (to reject password == email) WITHOUT
    // consuming it yet.
    const sel = await pool.query(
      'SELECT et.user_id, u.email FROM email_tokens et JOIN users u ON u.id = et.user_id ' +
      'WHERE et.token_hash = $1 AND et.purpose = $2 AND et.used_at IS NULL ' +
      'AND et.expires_at > now()',
      [th, 'reset'])
    const row = sel.rows[0]
    if(!row) return res.status(400).json({ ok: false, error: 'Invalid or expired link.' })
    if(password.toLowerCase() === String(row.email || '').toLowerCase()){
      return res.status(400).json({
        ok: false, error: 'Password must not be the same as your email.'
      })
    }
    const ph = await hashPassword(password)
    // Atomic single-use consume — only the first caller proceeds.
    const con = await pool.query(
      'UPDATE email_tokens SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL ' +
      'RETURNING user_id',
      [th])
    if(!con.rows.length) return res.status(400).json({ ok: false, error: 'Invalid or expired link.' })
    // Consuming a valid reset link also proves control of the mailbox, so verify the
    // account if it wasn't already and start the trial clock if unset — the same rule
    // the signup verify step uses. Existing email_verified_at / trial_ends_at are kept.
    await pool.query(
      'UPDATE users SET password_hash = $1, ' +
      'email_verified_at = COALESCE(email_verified_at, now()), ' +
      'trial_ends_at = CASE WHEN trial_ends_at IS NULL ' +
      '  THEN now() + make_interval(days => $3) ELSE trial_ends_at END ' +
      'WHERE id = $2',
      [ph, row.user_id, CFG.trialDays])
    // Invalidate every existing session for this user.
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [row.user_id])
    return res.json({ ok: true })
  } catch(e) {
    console.error('[auth] reset error:', e.message)
    return res.status(500).json({ ok: false, error: 'Something went wrong. Please try again.' })
  }
}

async function resendVerificationHandler(req, res){
  const email = cleanEmail(req.body && req.body.email)
  // Always the same generic 200 — never reveals whether the account exists or
  // whether it is already verified.
  const generic = () => ({
    ok: true,
    message: 'If that account exists and is unverified, a new verification link has been sent.'
  })
  try {
    if(!validEmail(email)) return res.json(generic())
    const out = generic()
    // Per-account cap (3/hour): over the cap we silently skip sending, same 200.
    if(!allowResend(failKey(email))) return res.json(out)
    const r = await pool.query(
      'SELECT id, email_verified_at FROM users WHERE email = $1', [email])
    const user = r.rows[0]
    if(user && !user.email_verified_at){
      // Invalidate any outstanding verification tokens, then mint a fresh single-use
      // one (store only its hash; 24h expiry).
      await pool.query(
        "UPDATE email_tokens SET used_at = now() " +
        "WHERE user_id = $1 AND purpose = 'verify' AND used_at IS NULL", [user.id])
      const token = randomToken()
      await pool.query(
        'INSERT INTO email_tokens(token_hash, user_id, purpose, expires_at) ' +
        'VALUES($1,$2,$3,$4)',
        [sha256hex(token), user.id, 'verify',
         new Date(Date.now() + VERIFY_HOURS * 3600000)])
      // Fire-and-forget so response time doesn't depend on mail latency.
      sendVerifyEmail(email, token).catch(() => {})
      console.log('[auth] resend_verification')
      recordEvent('resend_verification')
      if(TEST_MODE) out._token = token
    }
    return res.json(out)
  } catch(e) {
    console.error('[auth] resend error:', e.message)
    return res.json(generic())
  }
}

// ── AI gating (used by server.js /api/analyze-clause) ──────────────────────────
// The paid monthly counter resets on the first use of each calendar month. This
// derives the *effective* current-month usage from the stored row (treating a
// stale ai_month_start as zero) so a read is correct even before the reset write.
function paidMonthUsage(user){
  const start = user && user.ai_month_start ? new Date(user.ai_month_start) : null
  const now = new Date()
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  if(!start || start.getTime() < monthStart.getTime()) return 0
  return user.ai_uses_month || 0
}

// Resolve the session user (or null). Returns null when the DB is unavailable, so
// a missing DB simply reads as "not logged in" (→ login_required at the gate).
async function getAuthUser(req){
  if(!dbReady || !pool) return null
  try { return await currentUser(req) } catch(e){ return null }
}

// Pure decision: is this user allowed to run an AI analysis right now?
// caps = { trialCap, monthlyCap }. Returns { ok } or { ok:false, status, error }.
function evaluateAiAccess(user, caps){
  caps = caps || {}
  if(!user) return { ok: false, status: 401, error: 'login_required' }
  if(user.plan === 'paid'){
    if(paidMonthUsage(user) >= (caps.monthlyCap || CFG.paidMonthlyCap)){
      return { ok: false, status: 429, error: 'monthly_cap' }
    }
    return { ok: true }
  }
  if(user.plan === 'expired') return { ok: false, status: 402, error: 'trial_expired' }
  // trial (default)
  if(!user.trial_ends_at || new Date(user.trial_ends_at).getTime() <= Date.now()){
    return { ok: false, status: 402, error: 'trial_expired' }
  }
  if((user.ai_uses_total || 0) >= (caps.trialCap || CFG.trialAiCap)){
    return { ok: false, status: 402, error: 'trial_cap_reached' }
  }
  return { ok: true }
}

// Increment usage ONLY after a successful AI response. Atomic per-row UPDATE; the
// paid branch rolls the monthly counter over at the start of a new calendar month.
async function consumeAiUse(user){
  if(!dbReady || !pool || !user) return
  try {
    if(user.plan === 'paid'){
      await pool.query(
        "UPDATE users SET ai_uses_total = ai_uses_total + 1, " +
        "ai_uses_month = CASE WHEN ai_month_start IS NULL OR " +
        "  ai_month_start < date_trunc('month', now()) THEN 1 ELSE ai_uses_month + 1 END, " +
        "ai_month_start = CASE WHEN ai_month_start IS NULL OR " +
        "  ai_month_start < date_trunc('month', now()) THEN date_trunc('month', now()) " +
        "  ELSE ai_month_start END " +
        "WHERE id = $1", [user.id])
    } else {
      await pool.query('UPDATE users SET ai_uses_total = ai_uses_total + 1 WHERE id = $1',
        [user.id])
    }
  } catch(e) {
    console.error('[auth] consumeAiUse error:', e.message)
  }
}

// ── Manual admin (billing by hand before Stripe) ──────────────────────────────
// Never selects password_hash or any token.
async function listUsers(){
  if(!dbReady || !pool) return []
  const r = await pool.query(
    'SELECT id, email, email_verified_at, plan, trial_ends_at, ' +
    'ai_uses_total, ai_uses_month, created_at, ' +
    'subscription_status, plan_tier, current_period_end, is_founding, stripe_customer_id ' +
    'FROM users ORDER BY created_at DESC LIMIT 1000')
  return r.rows
}
// action: mark_paid | extend_trial | expire_now. Parameterized; action whitelisted.
async function adminUpdateUser(action, userId){
  if(!dbReady || !pool) return false
  if(!userId) return false
  try {
    if(action === 'mark_paid'){
      await pool.query('UPDATE users SET plan = $1 WHERE id = $2', ['paid', userId])
    } else if(action === 'extend_trial'){
      await pool.query(
        'UPDATE users SET plan = $1, ' +
        'trial_ends_at = GREATEST(COALESCE(trial_ends_at, now()), now()) + ' +
        'make_interval(days => $2) WHERE id = $3',
        ['trial', CFG.trialDays, userId])
    } else if(action === 'expire_now'){
      await pool.query('UPDATE users SET plan = $1, trial_ends_at = now() WHERE id = $2',
        ['expired', userId])
    } else if(action === 'mark_verified'){
      // Manually verify an account (and start the trial clock if unset), for users
      // who never received or clicked their verification email.
      await pool.query(
        'UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()), ' +
        'trial_ends_at = CASE WHEN trial_ends_at IS NULL ' +
        '  THEN now() + make_interval(days => $2) ELSE trial_ends_at END ' +
        'WHERE id = $1',
        [userId, CFG.trialDays])
    } else {
      return false
    }
    return true
  } catch(e) {
    console.error('[auth] adminUpdateUser error:', e.message)
    return false
  }
}

// Delete expired sessions and spent/expired email tokens. Best-effort; never throws.
async function cleanupExpired(){
  if(!dbReady || !pool) return
  try {
    await pool.query('DELETE FROM sessions WHERE expires_at < now()')
    await pool.query(
      'DELETE FROM email_tokens WHERE expires_at < now() OR used_at IS NOT NULL')
  } catch(e) {
    console.error('[auth] cleanup error:', e.message)
  }
}

// ── Wiring ───────────────────────────────────────────────────────────────────
async function initAuth(){
  const url = process.env.DATABASE_URL
  if(!url){
    console.error('[auth] DATABASE_URL not set — auth disabled; free tool unaffected')
    dbReady = false
    return false
  }
  try {
    const needSsl = !/localhost|127\.0\.0\.1|\.railway\.internal/.test(url)
    pool = new Pool({
      connectionString: url,
      ssl: needSsl ? { rejectUnauthorized: false } : false,
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 8000
    })
    // An idle client error must never crash the process.
    pool.on('error', (e) => console.error('[auth] pg pool error:', e.message))
    await pool.query(MIGRATION_SQL)
    dbReady = true
    console.log('[auth] database ready; auth endpoints live')
    // Clean up expired sessions and spent/expired email tokens: once now, then
    // every 6 hours. Keeps dead rows from accumulating. Never blocks startup.
    cleanupExpired()
    const sweep = setInterval(cleanupExpired, 6 * 3600 * 1000)
    if(sweep.unref) sweep.unref()
    return true
  } catch(e) {
    console.error('[auth] db init failed — auth disabled; free tool unaffected:', e.message)
    dbReady = false
    return false
  }
}

function mountAuth(app, opts){
  opts = opts || {}
  if(typeof opts.recordEvent === 'function') recordEvent = opts.recordEvent
  if(opts.caps){
    if(opts.caps.trialDays) CFG.trialDays = opts.caps.trialDays
    if(opts.caps.trialAiCap) CFG.trialAiCap = opts.caps.trialAiCap
    if(opts.caps.paidMonthlyCap) CFG.paidMonthlyCap = opts.caps.paidMonthlyCap
  }

  const express = require('express')
  const rateLimit = require('express-rate-limit')
  const router = express.Router()

  // Separate rate limits for auth: 10 req/min/IP overall, 5 signups/hour/IP, and
  // 3 verification-resends/hour/IP. The overall and signup caps are lifted in
  // AUTH_TEST_MODE (impossible in production) so the integration suite can run many
  // calls; the resend cap stays low so its 429 can be exercised by the tests.
  const authLimiter = rateLimit({
    windowMs: 60 * 1000, max: TEST_MODE ? 100000 : 10,
    standardHeaders: true, legacyHeaders: false,
    message: { ok: false, error: 'Too many attempts. Please wait a minute and try again.' }
  })
  const signupLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, max: TEST_MODE ? 100000 : 5,
    standardHeaders: true, legacyHeaders: false,
    message: { ok: false, error: 'Too many signups from this network. Please try again later.' }
  })
  const resendLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, max: 3,
    standardHeaders: true, legacyHeaders: false,
    message: { ok: false, error: 'Too many attempts. Please wait a minute and try again.' }
  })
  app.use('/api/auth', authLimiter)

  // Gate every auth route on DB availability, and require JSON content-type on POSTs
  // (defence-in-depth CSRF alongside the SameSite=Lax session cookie).
  router.use((req, res, next) => {
    if(!dbReady || !pool){
      return res.status(503).json({ ok: false, error: 'Service temporarily unavailable.' })
    }
    if(req.method === 'POST'){
      const ct = (req.headers['content-type'] || '').toLowerCase()
      if(!ct.includes('application/json')){
        return res.status(415).json({ ok: false, error: 'Content-Type must be application/json.' })
      }
    }
    next()
  })
  // JSON body parser capped at 10KB, with clean (stack-free) error responses.
  const jsonParser = express.json({ limit: '10kb' })
  router.use((req, res, next) => jsonParser(req, res, (err) => {
    if(err){
      if(err.type === 'entity.too.large' || err.status === 413 || err.statusCode === 413){
        return res.status(413).json({ ok: false, error: 'Request too large.' })
      }
      return res.status(400).json({ ok: false, error: 'Invalid JSON.' })
    }
    next()
  }))

  router.post('/signup', signupLimiter, signupHandler)
  router.post('/verify', verifyHandler)
  router.post('/login', loginHandler)
  router.post('/logout', logoutHandler)
  router.get('/me', meHandler)
  router.post('/forgot', forgotHandler)
  router.post('/reset', resetHandler)
  router.post('/resend-verification', resendLimiter, resendVerificationHandler)

  app.use('/api/auth', router)
}

module.exports = {
  initAuth, mountAuth,
  getAuthUser, evaluateAiAccess, consumeAiUse,
  listUsers, adminUpdateUser,
  // Shared with billing.js (same DB + Resend setup; no second pool/migration).
  getPool: () => pool,
  isDbReady: () => dbReady,
  sendEmail, emailShell,
  // Exposed for offline unit tests (pure, in-memory; no DB).
  allowResend
}
