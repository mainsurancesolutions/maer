const express = require('express')
const { Resend } = require('resend')
const path = require('path')
const crypto = require('crypto')
const app = express()
const PORT = process.env.PORT || 4000

// Railway runs behind a proxy — needed for correct req.ip in the
// contact-form rate limiter (otherwise every visitor shares one bucket)
app.set('trust proxy', 1)

// Cap body sizes so a flood can't send huge payloads.
app.use(express.json({ limit: '20kb' }))
app.use(express.urlencoded({ extended: true, limit: '20kb' }))

// ── Config / constants ────────────────────────────────────────────────────────
const GENERIC_FAIL = 'We could not send your message. ' +
  'Please email info@contractscompare.com directly.'
const ALLOWED_HOSTS = ['contractscompare.com', 'www.contractscompare.com']
const RECAPTCHA_ACTION = 'contact'      // must match the action the page executes
const RECAPTCHA_MIN_SCORE = 0.5
const MIN_FORM_AGE_MS = 3 * 1000        // reject submissions faster than 3s
const MAX_FORM_AGE_MS = 2 * 60 * 60 * 1000 // ...or older than 2 hours
const GLOBAL_EMAIL_CAP_PER_HOUR = 30    // protect the inbox overall
// HMAC key for the form time-token. Prefer SESSION_SECRET; otherwise derive a
// per-boot random key (tokens then reset on redeploy, which is acceptable).
const FORM_SECRET = process.env.SESSION_SECRET ||
  crypto.randomBytes(32).toString('hex')

// ── Rate limiting (in memory) ──────────────────────────────────────────────────
const contactSubmissions = new Map() // ip -> [timestamps]
function isRateLimited(ip) {
  let now = Date.now()
  let submissions = (contactSubmissions.get(ip) || [])
    .filter(t => now - t < 60 * 60 * 1000) // keep last hour
  if(submissions.length >= 3) { contactSubmissions.set(ip, submissions); return true }
  submissions.push(now)
  contactSubmissions.set(ip, submissions)
  return false
}
let emailSendTimes = [] // global rolling window of successful sends
function globalEmailCapReached() {
  let now = Date.now()
  emailSendTimes = emailSendTimes.filter(t => now - t < 60 * 60 * 1000)
  return emailSendTimes.length >= GLOBAL_EMAIL_CAP_PER_HOUR
}

// Running counters so the logs show accepted-vs-dropped at a glance (no personal
// data). logDrop records a silent-drop reason with its running count.
let acceptedCount = 0
const dropCounts = {}
function logDrop(reason) {
  dropCounts[reason] = (dropCounts[reason] || 0) + 1
  console.log('Contact dropped: ' + reason + ' (count ' + dropCounts[reason] + ')')
}

// ── Helpers ────────────────────────────────────────────────────────────────────
function hostOf(urlStr) {
  try { return new URL(urlStr).host.toLowerCase() } catch(e) { return '' }
}
// Require the request to originate from our own site (Origin, else Referer).
function originAllowed(req) {
  let origin = req.headers.origin
  let host = origin ? hostOf(origin) : hostOf(req.headers.referer || '')
  if(!host) return false
  return ALLOWED_HOSTS.includes(host)
}
// Signed form time-token: "<ts>.<hmac>" minted when the page loads.
function makeFormToken() {
  let ts = String(Date.now())
  let sig = crypto.createHmac('sha256', FORM_SECRET).update(ts).digest('hex')
  return ts + '.' + sig
}
function checkFormToken(tok) {
  if(typeof tok !== 'string' || tok.indexOf('.') === -1) return { ok: false, reason: 'missing' }
  let [ts, sig] = tok.split('.')
  let expected = crypto.createHmac('sha256', FORM_SECRET).update(ts).digest('hex')
  let a = Buffer.from(sig || ''), b = Buffer.from(expected)
  if(a.length !== b.length) return { ok: false, reason: 'invalid' }
  try { if(!crypto.timingSafeEqual(a, b)) return { ok: false, reason: 'invalid' } }
  catch(e) { return { ok: false, reason: 'invalid' } }
  let age = Date.now() - parseInt(ts, 10)
  if(!Number.isFinite(age)) return { ok: false, reason: 'invalid' }
  if(age < MIN_FORM_AGE_MS) return { ok: false, reason: 'too_fast' }
  if(age > MAX_FORM_AGE_MS) return { ok: false, reason: 'too_old' }
  return { ok: true }
}
// Returns Google's verification object, or null on network/parse error.
async function verifyRecaptcha(token) {
  try {
    let response = await fetch(
      'https://www.google.com/recaptcha/api/siteverify',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'secret=' + encodeURIComponent(process.env.RECAPTCHA_SECRET_KEY || '') +
          '&response=' + encodeURIComponent(token)
      }
    )
    return await response.json()
  } catch(e) {
    console.error('reCAPTCHA verify error:', e.message)
    return null
  }
}
// Content rules — returns a reason string if the message/fields should be dropped.
const SHORTENERS = ['bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'ow.ly', 'is.gd',
  'buff.ly', 'rebrand.ly', 'cutt.ly', 'rb.gy', 'shorturl.at', 'tiny.cc', 'bit.do']
function contentProblem(name, email, message, organization, interest) {
  if(!name || !email || !message) return 'missing_fields'
  if(name.length > 100) return 'name_too_long'
  if(email.length > 254) return 'email_too_long'
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'email_invalid'
  if((organization || '').length > 200) return 'org_too_long'
  if((interest || '').length > 100) return 'interest_too_long'
  if(message.length < 10) return 'message_too_short'
  if(message.length > 4000) return 'message_too_long'
  let urls = message.match(/(https?:\/\/|www\.)[^\s]+/gi) || []
  if(urls.length > 2) return 'too_many_urls'
  let lower = message.toLowerCase()
  if(SHORTENERS.some(s => lower.includes(s))) return 'shortener_link'
  return null
}

app.use(express.static(path.join(__dirname)))

// Mint a fresh time-token on page load (never cached).
app.get('/contact-token', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ t: makeFormToken() })
})

app.post('/contact', async (req, res) => {
  // Looks-like-success response (used for bot drops so they can't tell).
  const fakeSuccess = () => res.redirect('/?submitted=true')
  // Visible generic failure.
  const genericFail = (code) => res.status(code || 400).json({ ok: false, error: GENERIC_FAIL })
  try {
    // 1) Origin / Referer must be our own site.
    if(!originAllowed(req)) {
      console.log('Contact rejected: bad origin')
      return res.status(403).json({ ok: false, error: GENERIC_FAIL })
    }

    // 2) Per-IP rate limit (3/hour).
    let ip = req.ip || req.connection.remoteAddress
    if(isRateLimited(ip)) {
      console.log('Contact form rate limit hit')
      return res.status(429).json({
        ok: false,
        error: 'Too many messages. Please wait a few minutes ' +
          'or email info@contractscompare.com.'
      })
    }

    // 3) Honeypot — the hidden "website" field (no label, autocomplete off) is only
    //    filled by bots. (The autofill-prone company_website field was removed.)
    if(req.body.website) {
      logDrop('honeypot')
      return fakeSuccess()
    }

    const { name, email, organization, interest, message } = req.body

    // 4) Content / field validation — silent drop (fake success) on any failure.
    let bad = contentProblem(name, email, message, organization, interest)
    if(bad) {
      logDrop('content:' + bad)
      return fakeSuccess()
    }

    // 5) Time trap — must be 3s–2h since the form token was minted.
    let timeCheck = checkFormToken(req.body.form_token)
    if(!timeCheck.ok) {
      logDrop('time_trap:' + timeCheck.reason)
      return fakeSuccess()
    }

    // 6) reCAPTCHA v3 — FAIL CLOSED. Missing token, verify error, success=false,
    //    low score, wrong hostname, or wrong action all reject with a 400.
    let token = req.body['g-recaptcha-response']
    if(!token) {
      console.log('Contact rejected: missing reCAPTCHA token')
      return genericFail(400)
    }
    let v = await verifyRecaptcha(token)
    if(!v || v.success !== true) {
      console.log('Contact rejected: reCAPTCHA verify failed/errored')
      return genericFail(400)
    }
    let score = (typeof v.score === 'number') ? v.score : 0
    if(score < RECAPTCHA_MIN_SCORE) {
      console.log('Contact rejected: low reCAPTCHA score (' + score + ')')
      return genericFail(400)
    }
    let rHost = (v.hostname || '').toLowerCase()
    if(!ALLOWED_HOSTS.includes(rHost)) {
      console.log('Contact rejected: reCAPTCHA hostname mismatch')
      return genericFail(400)
    }
    if(v.action && v.action !== RECAPTCHA_ACTION) {
      console.log('Contact rejected: reCAPTCHA action mismatch')
      return genericFail(400)
    }

    // 7) Global inbox cap.
    if(globalEmailCapReached()) {
      console.log('Contact rejected: global email cap reached')
      return genericFail(429)
    }

    // 8) Send — footer carries the reCAPTCHA score for quick spam triage.
    const resend = new Resend(process.env.RESEND_API_KEY)
    const result = await resend.emails.send({
      from: 'ContractsCompare Website <noreply@contractscompare.com>',
      to: ['info@contractscompare.com'],
      replyTo: email,
      subject: 'New inquiry: ' + (interest || 'General'),
      text: `
New inquiry from ContractsCompare website

Name: ${name}
Email: ${email}
Organization: ${organization || 'Not provided'}
Interest: ${interest || 'Not specified'}

Message:
${message}

Time: ${new Date().toISOString()}
reCAPTCHA score: ${score}
      `
    })

    // Resend returns { data, error }; only success when error is empty. Log only
    // the error name/message — never the full response, the email, or the body.
    if(result.error) {
      console.error('Resend error:',
        result.error.name || '', result.error.message || '')
      return genericFail(500)
    }
    emailSendTimes.push(Date.now())
    acceptedCount++
    console.log('Contact accepted (sent ' + acceptedCount + '): score ' + score +
      ' | id ' + (result.data && result.data.id))
    return fakeSuccess()

  } catch(err) {
    // Normal error logging only — never log secrets, the request body, the
    // sender's email, or the message text.
    console.error('Contact form error:', err.message)
    return res.status(500).json({ ok: false, error: GENERIC_FAIL })
  }
})

// Clean URLs for the standalone pages (the .html files are also served by the
// static middleware above). Without these, the catch-all below would serve the
// marketing homepage for extensionless paths.
app.get('/help', (req, res) => {
  res.sendFile(path.join(__dirname, 'help.html'))
})
app.get('/privacy', (req, res) => {
  res.sendFile(path.join(__dirname, 'privacy.html'))
})
app.get('/tos', (req, res) => {
  res.sendFile(path.join(__dirname, 'tos.html'))
})

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'))
})
app.listen(PORT, () => {
  console.log('ContractsCompare website running on port ' + PORT)
})
