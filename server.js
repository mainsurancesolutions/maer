require('dotenv').config()
const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  initAuth, mountAuth,
  getAuthUser, evaluateAiAccess, consumeAiUse,
  listUsers, adminUpdateUser
} = require('./auth');

// ── Trial / usage caps (single source of truth) ───────────────────────────────
const TRIAL_DAYS = 30
const TRIAL_AI_CAP = 100
const PAID_MONTHLY_CAP = 1000
// Cost backstop: hard cap on TOTAL AI calls per day across ALL users (logged in,
// trial, paid, and anonymous). A bug or a leaked account cannot run up the bill
// beyond this. Returns 503 { error: 'ai_paused' } once reached.
const AI_GLOBAL_DAILY_CAP = 2000

// ── Anonymous "free taste" of AI analysis (before signup) ──────────────────────
const FREE_TASTE_PER_VISITOR = 2        // signed cc_free cookie
const FREE_TASTE_PER_IP_PER_DAY = 6     // in-memory, per hashed IP, resets daily
const FREE_TASTE_GLOBAL_PER_DAY = 150   // in-memory, resets daily

const isProd = process.env.NODE_ENV === 'production' ||
  !!process.env.RAILWAY_ENVIRONMENT_NAME ||
  !!process.env.RAILWAY_ENVIRONMENT

const app = express();
// Railway (and most PaaS hosts) inject the port via the PORT env var; fall back
// to 3000 for local development.
const PORT = process.env.PORT || 3000;

app.use(cors());

// Railway sits behind a proxy — trust the first hop so req.ip is the real
// client IP (required for the per-IP rate limiting below to work correctly).
app.set('trust proxy', 1)

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('X-XSS-Protection', '1; mode=block')
  // HSTS — browsers ignore it over plain HTTP, so it's safe to always send.
  res.setHeader('Strict-Transport-Security',
    'max-age=63072000; includeSubDomains')
  res.setHeader('Referrer-Policy',
    'strict-origin-when-cross-origin')
  res.setHeader('Permissions-Policy',
    'camera=(), microphone=(), geolocation=()')
  res.setHeader('Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' " +
        "https://unpkg.com " +
        "https://cdn.jsdelivr.net",
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self' https://fonts.gstatic.com",
      "connect-src 'self'",
      "img-src 'self' data:",
      "object-src 'none'",
      "frame-ancestors 'none'"
    ].join('; ')
  )
  next()
})

const rateLimit = require('express-rate-limit')

// Rate limit for AI analysis endpoint
// 20 requests per minute per IP
const aiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 20,
  message: {
    error: 'Too many analysis requests. ' +
      'Please wait a moment and try again.'
  },
  standardHeaders: true,
  legacyHeaders: false
})

// More generous limit for general app usage
const generalLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 200,
  message: { error: 'Too many requests.' },
  standardHeaders: true,
  legacyHeaders: false
})

// Apply rate limits
app.use('/api/analyze-clause', aiLimiter)
app.use('/api/', generalLimiter)

// ──────────────────────────────────────────────────────────────────────────────
// Anonymous usage counters — COUNTS ONLY. We never store or log IP addresses, user
// agents, cookies, document text, file names, or clause text; only a per-day tally
// of whitelisted event names. Any file I/O failure is swallowed so a stats problem
// can never take the app down.
// ──────────────────────────────────────────────────────────────────────────────
const STATS_DIR = process.env.DATA_DIR || './data'
const STATS_FILE = path.join(STATS_DIR, 'stats.json')
// The ONLY event names we will ever record. Anything else is rejected.
const EVENT_NAMES = [
  'page_load', 'sample_click', 'compare_run', 'ai_analysis',
  'ai_analysis_free',
  'session_save', 'session_load', 'single_doc_load', 'contact_click',
  'print_click', 'print_analysis',
  'signup', 'email_verified', 'login'
]
const ALLOWED_EVENTS = new Set(EVENT_NAMES)

// stats shape: { "YYYY-MM-DD": { "page_load": n, "compare_run": n, ... } }
let stats = {}
try {
  fs.mkdirSync(STATS_DIR, { recursive: true })
} catch(e) {
  console.error('[stats] could not create data dir:', e.message)
}
try {
  if(fs.existsSync(STATS_FILE)){
    stats = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')) || {}
  }
} catch(e) {
  console.error('[stats] could not load stats file:', e.message)
  stats = {}
}

// Debounced disk write — flush to disk at most once every 10 seconds.
let statsWriteTimer = null
function writeStatsNow(){
  try {
    fs.mkdirSync(STATS_DIR, { recursive: true })
    fs.writeFileSync(STATS_FILE, JSON.stringify(stats))
  } catch(e) {
    console.error('[stats] could not write stats file:', e.message)
  }
}
function scheduleStatsWrite(){
  if(statsWriteTimer) return
  statsWriteTimer = setTimeout(() => {
    statsWriteTimer = null
    writeStatsNow()
  }, 10 * 1000)
  // Don't let the debounce timer keep the process alive on shutdown
  if(statsWriteTimer.unref) statsWriteTimer.unref()
}

// Record one whitelisted event: bump its per-day counter, log a line (so Railway
// logs keep a record even if the file resets on redeploy), and schedule a write.
// Returns false for unknown events. Never throws.
function recordEvent(name){
  try {
    if(!ALLOWED_EVENTS.has(name)) return false
    const day = new Date().toISOString().substring(0, 10)
    if(!stats[day]) stats[day] = {}
    stats[day][name] = (stats[day][name] || 0) + 1
    console.log('[stat] ' + day + ' ' + name)
    scheduleStatsWrite()
    return true
  } catch(e) {
    console.error('[stats] record error:', e.message)
    return false
  }
}

// Flush any pending counts on shutdown so the last <10s aren't lost.
process.on('SIGTERM', () => {
  if(statsWriteTimer){ clearTimeout(statsWriteTimer); statsWriteTimer = null }
  writeStatsNow()
  process.exit(0)
})

// Serve index.html and all static assets from the project root
app.use(express.static(__dirname));

// Serve the bundled sample agreement (.docx) files statically
app.use('/samples', express.static(path.join(__dirname, 'samples')));

// List the bundled sample .docx files so the app can offer a "try with sample"
// demo without the user uploading their own (privacy-sensitive) documents.
app.get('/api/sample-files', (req, res) => {
  const samplesDir = path.join(__dirname, 'samples');
  const files = fs.readdirSync(samplesDir)
    .filter(f => f.endsWith('.docx'))
    .sort();
  res.json({ files: files.map(f => '/samples/' + f) });
});

// POST /api/event — record one anonymous usage event. Body {name}. Only whitelisted
// names are accepted; anything else is 400. Bodies over 1KB are rejected by the
// route-local JSON parser (defined BEFORE the global 50kb parser so the limit applies).
// We never log the body beyond the whitelisted event name. Responds 204.
app.post('/api/event', express.json({ limit: '1kb' }), (req, res) => {
  try {
    const name = req.body && req.body.name
    if(!recordEvent(name)){
      return res.status(400).json({ error: 'Unknown event' })
    }
    return res.status(204).end()
  } catch(e) {
    // Never let a stats failure surface to the client as an error
    return res.status(204).end()
  }
}, (err, req, res, next) => {
  // Route-scoped error handler for the JSON body parser. An oversized body (>1KB)
  // returns 413, any other parse error returns 400 — both cleanly, with no stack
  // trace logged (we handle the error here instead of falling through to Express's
  // default handler, which would print a stack).
  if(err && (err.type === 'entity.too.large' || err.status === 413 || err.statusCode === 413)){
    return res.status(413).end()
  }
  if(err){
    return res.status(400).end()
  }
  return next()
})

// GET /admin/stats — tiny private dashboard. Requires ?token=<STATS_TOKEN>. If
// STATS_TOKEN is unset the endpoint does not exist (404). noindex everywhere.
app.get('/admin/stats', (req, res) => {
  setAdminHeaders(res)
  const ok = adminTokenOk(req.query.token)
  // Unset token, or wrong/missing token, both look like "endpoint doesn't exist".
  if(ok === null || !ok) return res.status(404).send('Not found')
  const provided = typeof req.query.token === 'string' ? req.query.token : ''

  // JSON download of the full counts (counts only — no PII of any kind).
  if(req.query.format === 'json'){
    res.setHeader('Content-Type', 'application/json')
    return res.send(JSON.stringify(stats, null, 2))
  }

  // Last 30 days, newest first
  const days = []
  const now = Date.now()
  for(let i = 0; i < 30; i++){
    days.push(new Date(now - i * 86400000).toISOString().substring(0, 10))
  }

  // Column totals across the 30 days shown
  const totals = {}
  for(const ev of EVENT_NAMES) totals[ev] = 0

  let rows = ''
  for(const day of days){
    const dayStats = stats[day] || {}
    let cells = ''
    for(const ev of EVENT_NAMES){
      const v = dayStats[ev] || 0
      totals[ev] += v
      cells += '<td>' + v + '</td>'
    }
    rows += '<tr><th scope="row">' + day + '</th>' + cells + '</tr>'
  }
  let totalCells = ''
  for(const ev of EVENT_NAMES) totalCells += '<td>' + totals[ev] + '</td>'

  let headCells = ''
  for(const ev of EVENT_NAMES) headCells += '<th>' + ev + '</th>'

  const jsonHref = '/admin/stats?token=' +
    encodeURIComponent(provided) + '&format=json'

  const html = '<!DOCTYPE html>' +
    '<html lang="en"><head>' +
    '<meta charset="utf-8">' +
    '<meta name="robots" content="noindex,nofollow">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Usage Stats</title>' +
    '<style>' +
    'body{margin:0;background:#0f1d33;color:#e8edf5;' +
      'font-family:Arial,Helvetica,sans-serif;padding:32px}' +
    'h1{color:#c9a84c;font-size:20px;margin:0 0 4px}' +
    'p.sub{color:#9fb0c9;font-size:12px;margin:0 0 20px}' +
    'a.dl{display:inline-block;margin-bottom:20px;background:#c9a84c;' +
      'color:#0f1d33;text-decoration:none;font-weight:600;font-size:13px;' +
      'padding:8px 16px;border-radius:6px}' +
    'table{border-collapse:collapse;width:100%;font-size:12px}' +
    'th,td{border:1px solid #2a3c5a;padding:6px 10px;text-align:right}' +
    'th{color:#c9a84c;font-weight:600}' +
    'th[scope=row]{text-align:left;color:#e8edf5;font-weight:400}' +
    'thead th{position:sticky;top:0;background:#16294a}' +
    'tr.totals td,tr.totals th{background:#16294a;font-weight:700;' +
      'color:#e8edf5;border-top:2px solid #c9a84c}' +
    '</style></head><body>' +
    '<h1>ContractsCompare &mdash; Usage</h1>' +
    '<p class="sub">Anonymous aggregate counts only. Last 30 days.</p>' +
    '<a class="dl" href="' + jsonHref + '">Download JSON</a>' +
    '<table><thead><tr><th scope="col">Date</th>' + headCells +
    '</tr></thead><tbody>' + rows +
    '<tr class="totals"><th scope="row">Total</th>' + totalCells + '</tr>' +
    '</tbody></table></body></html>'

  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  return res.send(html)
})

// Shared token check for /admin/* pages. Returns null when STATS_TOKEN is unset
// (→ 404), true/false otherwise. Hashes both sides to a fixed 32 bytes before the
// constant-time compare, so neither the match nor the token length leaks via timing.
function adminTokenOk(provided){
  const expected = process.env.STATS_TOKEN
  if(!expected) return null
  const a = crypto.createHash('sha256')
    .update(typeof provided === 'string' ? provided : '').digest()
  const b = crypto.createHash('sha256').update(expected).digest()
  try { return crypto.timingSafeEqual(a, b) } catch(e) { return false }
}
// Per-render CSRF token for admin POST forms: HMAC(STATS_TOKEN, timestamp), valid
// for 2 hours. An attacker can't forge it without STATS_TOKEN, and it is distinct
// from the static URL token (defence beyond "knows the token in the URL").
function makeCsrf(){
  const secret = process.env.STATS_TOKEN || ''
  const ts = Date.now().toString()
  const sig = crypto.createHmac('sha256', secret).update(ts).digest('hex')
  return ts + '.' + sig
}
function checkCsrf(v){
  const secret = process.env.STATS_TOKEN || ''
  if(typeof v !== 'string') return false
  const dot = v.indexOf('.')
  if(dot === -1) return false
  const ts = v.slice(0, dot), sig = v.slice(dot + 1)
  const expected = crypto.createHmac('sha256', secret).update(ts).digest('hex')
  const a = Buffer.from(sig), b = Buffer.from(expected)
  if(a.length !== b.length) return false
  try { if(!crypto.timingSafeEqual(a, b)) return false } catch(e) { return false }
  const t = parseInt(ts, 10)
  if(!Number.isFinite(t) || Date.now() - t > 2 * 3600 * 1000) return false
  return true
}
// Headers for every admin page/response: no caching, and no Referer leaving the
// page (so the ?token=... query can't leak to third parties via Referer).
function setAdminHeaders(res){
  res.setHeader('X-Robots-Tag', 'noindex')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cache-Control', 'no-store')
}
function escHtml(s){
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

// GET /admin/users — manual billing view (before Stripe). noindex. 404 unless the
// token matches STATS_TOKEN. Never shows password hashes or tokens.
app.get('/admin/users', async (req, res) => {
  setAdminHeaders(res)
  const ok = adminTokenOk(req.query.token)
  if(ok === null || !ok) return res.status(404).send('Not found')

  let users = []
  try { users = await listUsers() }
  catch(e) { console.error('[admin] listUsers error:', e.message) }

  const token = escHtml(req.query.token)
  const csrf = escHtml(makeCsrf()) // per-render CSRF nonce for the action forms
  let rows = ''
  for(const u of users){
    const verified = u.email_verified_at ? 'yes' : 'no'
    const trialEnds = u.trial_ends_at
      ? new Date(u.trial_ends_at).toISOString().substring(0, 10) : '—'
    const created = u.created_at
      ? new Date(u.created_at).toISOString().substring(0, 10) : '—'
    const mkForm = (action, label) =>
      '<form method="POST" action="/admin/users/action" style="display:inline">' +
      '<input type="hidden" name="token" value="' + token + '">' +
      '<input type="hidden" name="csrf" value="' + csrf + '">' +
      '<input type="hidden" name="user_id" value="' + escHtml(u.id) + '">' +
      '<input type="hidden" name="action" value="' + action + '">' +
      '<button type="submit" class="act">' + label + '</button></form>'
    rows += '<tr>' +
      '<td class="l">' + escHtml(u.email) + '</td>' +
      '<td>' + verified + '</td>' +
      '<td>' + escHtml(u.plan) + '</td>' +
      '<td>' + trialEnds + '</td>' +
      '<td>' + (u.ai_uses_total || 0) + '</td>' +
      '<td>' + created + '</td>' +
      '<td class="l">' + mkForm('mark_paid', 'Mark paid') + ' ' +
        mkForm('extend_trial', 'Extend 30d') + ' ' +
        mkForm('expire_now', 'Expire now') + '</td>' +
      '</tr>'
  }
  if(!rows) rows = '<tr><td colspan="7" class="l">No users yet.</td></tr>'

  const html = '<!DOCTYPE html><html lang="en"><head>' +
    '<meta charset="utf-8">' +
    '<meta name="robots" content="noindex,nofollow">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Users</title><style>' +
    'body{margin:0;background:#0f1d33;color:#e8edf5;' +
      'font-family:Arial,Helvetica,sans-serif;padding:32px}' +
    'h1{color:#c9a84c;font-size:20px;margin:0 0 4px}' +
    'p.sub{color:#9fb0c9;font-size:12px;margin:0 0 20px}' +
    'table{border-collapse:collapse;width:100%;font-size:12px}' +
    'th,td{border:1px solid #2a3c5a;padding:6px 10px;text-align:right}' +
    'td.l,th.l{text-align:left}' +
    'th{color:#c9a84c;font-weight:600;background:#16294a}' +
    'button.act{background:#c9a84c;color:#0f1d33;border:none;border-radius:4px;' +
      'font-size:11px;font-weight:600;padding:4px 8px;cursor:pointer;margin:0 2px}' +
    '</style></head><body>' +
    '<h1>ContractsCompare &mdash; Users</h1>' +
    '<p class="sub">Manual billing. Counts only; no password hashes or tokens shown.</p>' +
    '<table><thead><tr>' +
    '<th class="l">Email</th><th>Verified</th><th>Plan</th>' +
    '<th>Trial ends</th><th>Analyses</th><th>Created</th><th class="l">Actions</th>' +
    '</tr></thead><tbody>' + rows + '</tbody></table></body></html>'

  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  return res.send(html)
})

// POST /admin/users/action — apply one manual billing action, then redirect back.
// Token travels in a hidden field (same trust model as the /admin/stats query token).
app.post('/admin/users/action',
  express.urlencoded({ extended: false, limit: '10kb' }),
  async (req, res) => {
    setAdminHeaders(res)
    const token = req.body && req.body.token
    const ok = adminTokenOk(token)
    if(ok === null || !ok) return res.status(404).send('Not found')
    // Per-request CSRF check IN ADDITION to the secret token — a forged cross-site
    // POST can't supply a valid, unexpired HMAC nonce.
    if(!checkCsrf(req.body && req.body.csrf)) return res.status(404).send('Not found')
    await adminUpdateUser(req.body && req.body.action, req.body && req.body.user_id)
    return res.redirect('/admin/users?token=' + encodeURIComponent(token))
  })

// Accounts backend (Phase 3b). Mounted BEFORE the global 50kb JSON parser so the
// auth router's own 10KB parser governs /api/auth bodies. Auth events feed the same
// anonymous counter (counts only — no emails or IDs).
mountAuth(app, {
  recordEvent,
  caps: {
    trialDays: TRIAL_DAYS,
    trialAiCap: TRIAL_AI_CAP,
    paidMonthlyCap: PAID_MONTHLY_CAP
  }
})

app.use(express.json({ limit: '50kb' }))

// ──────────────────────────────────────────────────────────────────────────────
// Anonymous free-taste limiter. Lets a logged-out visitor run a couple of AI
// analyses before signing up, with three independent caps. The per-IP and global
// counters live ONLY in memory (reset daily) — IPs are never written to disk, a
// database, or logs (only a salted hash is used as an in-memory map key).
// ──────────────────────────────────────────────────────────────────────────────
let freeIpMap = new Map()      // ipHash -> count for the current day
let freeGlobalCount = 0        // total anonymous analyses today
let freeDayKey = new Date().toISOString().substring(0, 10)
const FREE_IP_SALT = crypto.randomBytes(16).toString('hex') // per-process, never logged
let warnedNoSecret = false

// Global AI cost backstop (ALL users, resets daily, in memory).
let aiGlobalCount = 0
let aiGlobalDayKey = new Date().toISOString().substring(0, 10)
let aiPausedLogged = false
function aiGlobalHasRoom(){
  const d = new Date().toISOString().substring(0, 10)
  if(d !== aiGlobalDayKey){ aiGlobalDayKey = d; aiGlobalCount = 0; aiPausedLogged = false }
  return aiGlobalCount < AI_GLOBAL_DAILY_CAP
}
function bumpAiGlobal(){
  const d = new Date().toISOString().substring(0, 10)
  if(d !== aiGlobalDayKey){ aiGlobalDayKey = d; aiGlobalCount = 0; aiPausedLogged = false }
  aiGlobalCount += 1
}

function rollFreeDayIfNeeded(){
  const d = new Date().toISOString().substring(0, 10)
  if(d !== freeDayKey){ freeDayKey = d; freeIpMap = new Map(); freeGlobalCount = 0 }
}
function freeIpKey(req){
  // Same IP source the rate limiter uses (req.ip, with trust proxy set above).
  return crypto.createHash('sha256')
    .update(FREE_IP_SALT + '|' + (req.ip || '')).digest('hex')
}
function readFreeCookie(req){
  const secret = process.env.SESSION_SECRET
  if(!secret) return 0
  const h = req.headers.cookie
  if(!h) return 0
  let raw = null
  for(const part of h.split(';')){
    const i = part.indexOf('=')
    if(i !== -1 && part.slice(0, i).trim() === 'cc_free'){
      raw = decodeURIComponent(part.slice(i + 1).trim()); break
    }
  }
  if(!raw) return 0
  const dot = raw.lastIndexOf('.')
  if(dot === -1) return 0
  const countStr = raw.slice(0, dot)
  const sig = raw.slice(dot + 1)
  const expected = crypto.createHmac('sha256', secret).update(countStr).digest('hex')
  const a = Buffer.from(sig), b = Buffer.from(expected)
  // Invalid or missing signature counts as zero uses.
  if(a.length !== b.length) return 0
  try { if(!crypto.timingSafeEqual(a, b)) return 0 } catch(e) { return 0 }
  const n = parseInt(countStr, 10)
  return (Number.isFinite(n) && n >= 0) ? n : 0
}
function setFreeCookie(res, count){
  const secret = process.env.SESSION_SECRET
  if(!secret) return
  const sig = crypto.createHmac('sha256', secret).update(String(count)).digest('hex')
  res.cookie('cc_free', count + '.' + sig, {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
    path: '/',
    maxAge: 365 * 24 * 3600 * 1000
  })
}
// Returns { allowed:true, count, ipKey } or { allowed:false, status, error }.
function checkFreeTaste(req){
  rollFreeDayIfNeeded()
  if(!process.env.SESSION_SECRET){
    if(!warnedNoSecret){
      console.warn('[free-taste] SESSION_SECRET not set — anonymous free taste disabled')
      warnedNoSecret = true
    }
    return { allowed: false, status: 401, error: 'free_taste_used' }
  }
  if(freeGlobalCount >= FREE_TASTE_GLOBAL_PER_DAY){
    return { allowed: false, status: 503, error: 'free_taste_unavailable' }
  }
  const count = readFreeCookie(req)
  if(count >= FREE_TASTE_PER_VISITOR){
    return { allowed: false, status: 401, error: 'free_taste_used' }
  }
  const ipKey = freeIpKey(req)
  if((freeIpMap.get(ipKey) || 0) >= FREE_TASTE_PER_IP_PER_DAY){
    return { allowed: false, status: 401, error: 'free_taste_used' }
  }
  return { allowed: true, count, ipKey }
}
// Charge one anonymous use after a successful response; returns the new count.
function consumeFreeTaste(res, state){
  rollFreeDayIfNeeded()
  const newCount = state.count + 1
  setFreeCookie(res, newCount)
  freeIpMap.set(state.ipKey, (freeIpMap.get(state.ipKey) || 0) + 1)
  freeGlobalCount += 1
  return newCount
}

// POST /api/analyze-clause — Phase 2: strategic AI analysis of a single clause.
// The Anthropic API key stays server-side (process.env.ANTHROPIC_API_KEY); the
// browser never sees it. Uses the Messages API (verified against the Claude API
// reference: /v1/messages, x-api-key + anthropic-version 2023-06-01, model +
// max_tokens + system + messages; response text at data.content[0].text).
app.post('/api/analyze-clause', async (req, res) => {
  try {
    // ── AI gating ──
    // Logged-in users follow trial/paid rules. Logged-out users get a small
    // anonymous "free taste" before signup. (The free comparison tool is never gated.)
    const authUser = await getAuthUser(req)
    let anonFree = null
    if(authUser){
      const gate = evaluateAiAccess(authUser, {
        trialCap: TRIAL_AI_CAP, monthlyCap: PAID_MONTHLY_CAP
      })
      if(!gate.ok){
        return res.status(gate.status).json({ error: gate.error })
      }
    } else {
      anonFree = checkFreeTaste(req)
      if(!anonFree.allowed){
        return res.status(anonFree.status).json({ error: anonFree.error })
      }
    }

    // Global cost backstop for EVERYONE — a bug or leaked account cannot run up the
    // Anthropic bill beyond AI_GLOBAL_DAILY_CAP/day.
    if(!aiGlobalHasRoom()){
      if(!aiPausedLogged){
        console.warn('[ai] global daily cap reached (' + AI_GLOBAL_DAILY_CAP +
          ') — AI paused for the rest of the day')
        aiPausedLogged = true
      }
      return res.status(503).json({ error: 'ai_paused' })
    }

    let { clauseText, negotiationSide,
            clauseHistory, totalVersions } = req.body

    if(!clauseText || clauseText.trim().length < 10){
      return res.status(400).json({
        error: 'Clause text too short to analyze'
      })
    }

    // Sanitize input
    clauseText = clauseText
      .replace(/<[^>]*>/g, '') // strip HTML tags
      .replace(/[^\x20-\x7E\n\r\t]/g, ' ') // printable ASCII only
      .trim()
      .substring(0, 5000) // max 5000 chars

    if(clauseText.length < 10) {
      return res.status(400).json({
        error: 'Clause text too short to analyze'
      })
    }

    const sideLabel = negotiationSide === 'sellside'
      ? 'Sell-Side' : 'Buy-Side'

    // Fetch relevant precedents from library
    let precedentSection = ''
    try {
      const precedentsPath = path.join(
        __dirname, 'precedents', 'index.json')
      if(fs.existsSync(precedentsPath)) {
        const library = JSON.parse(
          fs.readFileSync(precedentsPath, 'utf8'))

        function detectClauseType(text) {
          let lower = text.toLowerCase()
          if(lower.includes('material adverse'))
            return 'MAE'
          if(lower.includes('indemnif') ||
             lower.includes('shall not exceed'))
            return 'indemnification'
          if(lower.includes('termination fee'))
            return 'termination_fee'
          if(lower.includes('working capital'))
            return 'purchase_price_adjustment'
          if(lower.includes('non-compet') ||
             lower.includes('restrictive'))
            return 'non_compete'
          return 'reps_warranties'
        }

        let clauseType = detectClauseType(clauseText)
        let precedents = []

        for(let deal of (library.deals || [])) {
          if(deal.clauses && deal.clauses[clauseType]) {
            precedents.push({
              company: deal.entity_name || deal.company,
              year: deal.year,
              industry: deal.industry,
              size_mm: deal.deal_size_mm,
              text: deal.clauses[clauseType]
                .substring(0, 600)
            })
          }
        }

        if(precedents.length > 0) {
          precedentSection = '\n\nPRECEDENT LIBRARY - ' +
            'Similar clauses from real negotiated transactions ' +
            'in the $250M-$750M range:\n'
          for(let p of precedents.slice(0, 3)) {
            precedentSection += '\n' + p.company +
              ' (' + p.industry + ', ' + p.year +
              ', $' + p.size_mm + 'M deal):\n"' +
              p.text + '"\n'
          }
        }
      }
    } catch(e) {
      console.error('Precedent fetch error:', e)
    }

    let historySection = ''
    if(clauseHistory && clauseHistory.length > 1){
      historySection = '\n\nNEGOTIATION HISTORY across all ' +
        totalVersions + ' versions:\n'
      for(let h of clauseHistory){
        historySection += '\n' + h.versionName + ':\n"' +
          h.text + '"\n'
      }
      if(clauseHistory.length >= 2){
        let first = clauseHistory[0]
        let last = clauseHistory[clauseHistory.length-1]
        historySection += '\nThis clause has evolved across ' +
          clauseHistory.length + ' versions, from "' +
          first.versionName + '" to "' +
          last.versionName + '".'
      }
    }

    const systemPrompt = `You are an expert attorney's
assistant specializing in contract negotiation across M&A
transactions, real estate deals, derivatives,
insurance agreements, and other complex multi-party
negotiations.

When negotiation history is provided, analyze the
TREND carefully:
- Which party has made more concessions
- Whether the current position is favorable or unfavorable
- What leverage exists based on the negotiation history
- What language the lawyer may wish to consider next

Structure your response with EXACTLY these four headers:

**WHAT THIS CLAUSE MEANS**
[Plain explanation of what this clause does]

**NEGOTIATION ANALYSIS**
[If history provided: analyze the trend, concessions made,
current position vs market standard.
If no history: why this clause matters for this position]

**MARKET CONTEXT**
[What is typical in comparable negotiations]
When precedent clauses from real transactions are provided, reference them specifically by company name and year to ground your Market Context and Suggested Position in actual negotiated outcomes.

**SUGGESTED POSITION**
[Lead with one sentence of rationale ending in a colon, then
suggest language the lawyer may wish to consider — after the
colon, give just the language itself, no asterisks and no
further preamble.]

Be direct. You are advising a sophisticated attorney.
Under 500 words total.`

    // Single-draft guidance: with one version (or no history), tell the model not to
    // invent a negotiation trail and to keep NEGOTIATION ANALYSIS a short market read.
    let singleDraftNote = ''
    if(totalVersions === 1 || !clauseHistory || clauseHistory.length === 0){
      singleDraftNote = `\n\nThis is a single draft with no negotiation ` +
        `history. Under NEGOTIATION ANALYSIS, do not speculate about prior ` +
        `changes. Instead assess how favorable this draft is to the ${sideLabel} ` +
        `and where it departs from market, and keep it to 3-4 sentences. Do not ` +
        `invent revisions.`
    }

    const userPrompt = `I am representing the ${sideLabel}.

Current clause (${totalVersions > 1 ?
  'Version ' + totalVersions : 'current version'}):
"${clauseText.trim()}"
${historySection}
${precedentSection}

Analyze from my ${sideLabel} perspective.${singleDraftNote}`

    const response = await fetch(
      'https://api.anthropic.com/v1/messages',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 1024,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }]
        })
      }
    )

    if(!response.ok){
      const errData = await response.json()
      console.error('Claude API error:',
        JSON.stringify(errData))
      return res.status(500).json({
        error: 'AI analysis failed. Please try again.'
      })
    }

    const data = await response.json()
    const analysisText = data.content[0].text

    // Charge quota ONLY after a successful AI response.
    bumpAiGlobal() // count every successful call toward the global daily backstop
    const out = {
      analysis: analysisText,
      side: sideLabel,
      versionsAnalyzed: clauseHistory ? clauseHistory.length : 1
    }
    if(authUser){
      await consumeAiUse(authUser) // atomic per-row
      recordEvent('ai_analysis')
    } else {
      // Anonymous: bump cookie + in-memory counters, set the updated cookie, and
      // tell the client how many free analyses remain.
      const newCount = consumeFreeTaste(res, anonFree)
      recordEvent('ai_analysis_free')
      out.freeLeft = Math.max(0, FREE_TASTE_PER_VISITOR - newCount)
    }

    res.json(out)

  } catch(err) {
    console.error('Analyze clause error:', err.message)
    res.status(500).json({
      error: 'Something went wrong. Please try again.'
    })
  }
})

app.post('/api/search-precedents', (req, res) => {
  try {
    const { clauseText, industry } = req.body
    const precedentsPath = path.join(
      __dirname, 'precedents', 'index.json')

    if(!fs.existsSync(precedentsPath)) {
      return res.json({ precedents: [] })
    }

    const library = JSON.parse(
      fs.readFileSync(precedentsPath, 'utf8'))

    if(!library.deals || library.deals.length === 0) {
      return res.json({ precedents: [] })
    }

    // Detect clause type from clicked text
    function detectClauseType(text) {
      let lower = (text || '').toLowerCase()
      if(lower.includes('material adverse') ||
         lower.includes('mae')) return 'MAE'
      if(lower.includes('indemnif') ||
         lower.includes('liability') ||
         lower.includes('shall not exceed'))
        return 'indemnification'
      if(lower.includes('termination fee') ||
         lower.includes('break-up'))
        return 'termination_fee'
      if(lower.includes('closing') &&
         lower.includes('condition'))
        return 'closing_conditions'
      if(lower.includes('non-compet') ||
         lower.includes('noncompet') ||
         lower.includes('restrictive'))
        return 'non_compete'
      if(lower.includes('working capital') ||
         lower.includes('purchase price adjust'))
        return 'purchase_price_adjustment'
      if(lower.includes('represent') ||
         lower.includes('warrant'))
        return 'reps_warranties'
      return null
    }

    let clauseType = detectClauseType(clauseText)

    // Find deals with matching clause type
    let matches = []
    for(let deal of library.deals) {
      if(!deal.clauses) continue

      // If we detected a clause type, prefer matches
      let clauseText_found = null
      let matchedType = null
      if(clauseType && deal.clauses[clauseType]) {
        clauseText_found = deal.clauses[clauseType]
        matchedType = clauseType
      } else {
        // Return first available clause as context
        let firstKey = Object.keys(deal.clauses)[0]
        if(firstKey) {
          clauseText_found = deal.clauses[firstKey]
          matchedType = firstKey
        }
      }

      if(clauseText_found) {
        // --- reconstructed from here (original message was truncated) ---
        matches.push({
          company: deal.company,
          buyer: deal.buyer,
          industry: deal.industry,
          deal_size_mm: deal.deal_size_mm,
          year: deal.year,
          clause_type: matchedType,
          exact_match: matchedType === clauseType,
          clause_text: clauseText_found,
          source_url: deal.source_url
        })
      }
    }

    // Exact clause-type matches first, then same-industry, then the rest
    matches.sort((a, b) =>
      (b.exact_match - a.exact_match) ||
      ((industry && b.industry === industry ? 1 : 0) -
       (industry && a.industry === industry ? 1 : 0))
    )

    res.json({ clauseType: clauseType, precedents: matches })

  } catch(err) {
    console.error('Search precedents error:', err)
    res.json({ precedents: [] })
  }
})

app.listen(PORT, () => {
  console.log('ContractsCompare server running on port ' + PORT);
});

// Kick off the DB migration + pool in the background. If it fails, the app keeps
// serving the free tool and auth endpoints return 503 (handled in auth.js).
initAuth().catch((e) => console.error('[auth] init error:', e.message));
