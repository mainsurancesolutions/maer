// ──────────────────────────────────────────────────────────────────────────────
// Stripe billing — TEST MODE ONLY.
//
// Hard guarantees:
//  - Live keys are refused (sk_live_/rk_live_ → the client never initializes).
//  - ALL Stripe config comes from environment variables; secrets are never printed
//    or logged (only the NAMES of missing vars are logged).
//  - No card data is ever stored — only Stripe ids and the derived subscription
//    state live in our DB (added via auth.js's idempotent migration).
//  - The webhook verifies the raw-body signature and is idempotent (stripe_events).
//
// Env:
//   STRIPE_SECRET_KEY        sk_test_...
//   STRIPE_WEBHOOK_SECRET    whsec_...
//   STRIPE_PRICE_ANNUAL      Annual plan ($99/mo billed yearly)
//   STRIPE_PRICE_MONTHLY     Monthly plan ($129/mo)
//   STRIPE_PRICE_FOUNDING    Founding plan ($79/mo) — promo-gated
//   STRIPE_FOUNDING_ENABLED  '1' to allow the Founding plan to be selected
//   FOUNDING_PROMO_CODE      (optional) extra code the client must send for Founding
//   APP_URL                  base URL for success/cancel/return (default prod app)
// ──────────────────────────────────────────────────────────────────────────────
const auth = require('./auth')

const APP_URL = (process.env.APP_URL || 'https://app.contractscompare.com').replace(/\/+$/, '')
const PLAN_TIERS = ['annual', 'monthly', 'founding']

// ── Stripe client (lazy; live keys refused) ──────────────────────────────────
let _stripe = null
function getStripe() {
  if (_stripe) return _stripe
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) throw new Error('STRIPE_SECRET_KEY is not set')
  if (key.startsWith('sk_live_') || key.startsWith('rk_live_')) {
    throw new Error('live Stripe key refused — this build is test mode only')
  }
  _stripe = require('stripe')(key)
  return _stripe
}

function requiredConfig() {
  const need = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PRICE_ANNUAL', 'STRIPE_PRICE_MONTHLY']
  const missing = need.filter(k => !process.env[k])
  return { ok: missing.length === 0, missing }
}
function liveKeyPresent() {
  const k = process.env.STRIPE_SECRET_KEY || ''
  return k.startsWith('sk_live_') || k.startsWith('rk_live_')
}

// ── Price <-> tier mapping ────────────────────────────────────────────────────
function priceFor(tier) {
  if (tier === 'annual') return process.env.STRIPE_PRICE_ANNUAL
  if (tier === 'monthly') return process.env.STRIPE_PRICE_MONTHLY
  if (tier === 'founding') return process.env.STRIPE_PRICE_FOUNDING
  return null
}
// A configured plan price must be a Stripe Price id ("price_..."), never a Product
// id ("prod_...") or anything else — line_items[].price requires a Price id.
function isValidPriceId(v) { return typeof v === 'string' && v.startsWith('price_') }
function planTierFromPriceId(priceId) {
  if (!priceId) return null
  if (priceId === process.env.STRIPE_PRICE_ANNUAL) return 'annual'
  if (priceId === process.env.STRIPE_PRICE_MONTHLY) return 'monthly'
  if (priceId === process.env.STRIPE_PRICE_FOUNDING) return 'founding'
  return null
}
// Founding is selectable only when the env switch is on (and, if set, the promo code matches).
function foundingAllowed(body) {
  if (process.env.STRIPE_FOUNDING_ENABLED !== '1') return false
  const required = process.env.FOUNDING_PROMO_CODE
  if (required) return !!body && body.promo === required
  return true
}

// ── Subscription → user-state mapping (pure) ─────────────────────────────────
// plan is the access tier used by the AI gate (trial|paid|expired). Active and
// past_due (grace) both map to 'paid'; canceled/unpaid to 'expired'. Statuses that
// don't grant/deny access (incomplete, paused) return null → plan is left unchanged.
function mapStatusToPlan(status) {
  switch (status) {
    case 'active':
    case 'trialing':
    case 'past_due':
      return 'paid'
    case 'canceled':
    case 'unpaid':
    case 'incomplete_expired':
      return 'expired'
    default:
      return null
  }
}
function subPeriodEnd(sub) {
  if (!sub) return null
  let ts = sub.current_period_end
  if (!ts && sub.items && sub.items.data && sub.items.data[0]) ts = sub.items.data[0].current_period_end
  return ts ? new Date(ts * 1000) : null
}
function subPriceId(sub) {
  try { return sub.items.data[0].price.id } catch (e) { return null }
}
function buildUserUpdateFromSubscription(sub) {
  const tier = planTierFromPriceId(subPriceId(sub))
  return {
    stripe_subscription_id: sub.id,
    stripe_customer_id: typeof sub.customer === 'string' ? sub.customer : (sub.customer && sub.customer.id) || null,
    subscription_status: sub.status || null,
    plan_tier: tier,
    current_period_end: subPeriodEnd(sub),
    plan: mapStatusToPlan(sub.status), // null → leave unchanged
    is_founding: tier === 'founding'
  }
}

// ── DB sync (uses auth.js's pool; no second pool/migration) ───────────────────
async function syncSubscription(sub) {
  const pool = auth.getPool()
  if (!pool) return
  const u = buildUserUpdateFromSubscription(sub)
  if (!u.stripe_customer_id && !u.stripe_subscription_id) return
  await pool.query(
    'UPDATE users SET ' +
    'stripe_subscription_id = $1, ' +
    'subscription_status = $2, ' +
    'plan_tier = COALESCE($3, plan_tier), ' +
    'current_period_end = $4, ' +
    'plan = COALESCE($5, plan), ' +
    'is_founding = is_founding OR $6 ' +
    'WHERE stripe_customer_id = $7 OR stripe_subscription_id = $1',
    [u.stripe_subscription_id, u.subscription_status, u.plan_tier,
     u.current_period_end, u.plan, !!u.is_founding, u.stripe_customer_id])
}
async function markPastDueByCustomer(customerId) {
  const pool = auth.getPool()
  if (!pool || !customerId) return
  await pool.query(
    "UPDATE users SET subscription_status = 'past_due' WHERE stripe_customer_id = $1", [customerId])
}
async function ensureCustomer(user) {
  if (user.stripe_customer_id) return user.stripe_customer_id
  const stripe = getStripe()
  const cust = await stripe.customers.create({ email: user.email, metadata: { user_id: user.id } })
  const pool = auth.getPool()
  if (pool) await pool.query('UPDATE users SET stripe_customer_id = $1 WHERE id = $2', [cust.id, user.id])
  return cust.id
}

// ── Route handlers ────────────────────────────────────────────────────────────
function cfgError(res, missing) {
  return res.status(503).json({
    error: 'billing_not_configured',
    message: 'Billing is not configured yet' + (missing && missing.length ? ' (missing: ' + missing.join(', ') + ')' : '') + '.'
  })
}
function billingFail(res, e) {
  // Log Stripe's non-secret diagnostics (type / code / HTTP status / message) so the
  // real cause is visible in the logs. Stripe error fields never contain the secret
  // key. The user-facing message stays friendly and generic.
  const type = (e && e.type) || '-'
  const code = (e && e.code) || '-'
  const status = (e && e.statusCode) || '-'
  const msg = (e && e.message) || String(e)
  console.error('[billing] request failed: type=' + type + ' code=' + code +
    ' status=' + status + ' msg=' + msg)
  return res.status(502).json({ error: 'billing_error', message: 'Billing request failed. Please try again.' })
}

async function checkoutHandler(req, res) {
  if (liveKeyPresent()) return res.status(503).json({ error: 'billing_disabled', message: 'Billing disabled (live key).' })
  if (!process.env.STRIPE_SECRET_KEY) return cfgError(res, ['STRIPE_SECRET_KEY'])
  let user
  try { user = await auth.getAuthUser(req) } catch (e) { user = null }
  if (!user) return res.status(401).json({ error: 'login_required', message: 'Please log in first.' })

  const tier = req.body && req.body.plan
  if (!PLAN_TIERS.includes(tier)) return res.status(400).json({ error: 'invalid_plan', message: 'Choose Annual or Monthly.' })
  if (tier === 'founding' && !foundingAllowed(req.body)) {
    return res.status(403).json({ error: 'founding_unavailable', message: 'The Founding plan is not available.' })
  }
  const priceId = priceFor(tier)
  if (!priceId) return cfgError(res, ['STRIPE_PRICE_' + tier.toUpperCase()])
  // Validate the price id BEFORE creating a Stripe customer — a misconfigured value
  // (e.g. a Product id) must fail fast and clean, never leaving an orphan customer
  // that would later make "Manage billing" appear for a non-subscriber.
  if (!isValidPriceId(priceId)) {
    const hint = (typeof priceId === 'string' && priceId.startsWith('prod_'))
      ? ' (looks like a Product id — set it to the Price id under that product)' : ''
    console.error('[billing] misconfigured STRIPE_PRICE_' + tier.toUpperCase() +
      ': value must be a Stripe Price id starting with "price_"' + hint)
    return res.status(500).json({ error: 'billing_misconfigured',
      message: 'This plan is temporarily unavailable. Please try again shortly or contact support.' })
  }

  try {
    const stripe = getStripe()
    const customerId = await ensureCustomer(user)
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      automatic_tax: { enabled: true },
      billing_address_collection: 'required',
      customer_update: { address: 'auto', name: 'auto' },
      allow_promotion_codes: true,
      client_reference_id: String(user.id),
      metadata: { user_id: String(user.id), plan_tier: tier },
      subscription_data: { metadata: { user_id: String(user.id), plan_tier: tier } },
      success_url: APP_URL + '/?billing=success',
      cancel_url: APP_URL + '/?billing=cancel'
    })
    return res.json({ url: session.url })
  } catch (e) { return billingFail(res, e) }
}

async function portalHandler(req, res) {
  if (liveKeyPresent()) return res.status(503).json({ error: 'billing_disabled', message: 'Billing disabled (live key).' })
  if (!process.env.STRIPE_SECRET_KEY) return cfgError(res, ['STRIPE_SECRET_KEY'])
  let user
  try { user = await auth.getAuthUser(req) } catch (e) { user = null }
  if (!user) return res.status(401).json({ error: 'login_required', message: 'Please log in first.' })
  if (!user.stripe_customer_id) {
    return res.status(400).json({ error: 'no_subscription', message: 'No billing account yet — subscribe first.' })
  }
  try {
    const stripe = getStripe()
    const session = await stripe.billingPortal.sessions.create({
      customer: user.stripe_customer_id,
      return_url: APP_URL + '/?billing=portal'
    })
    return res.json({ url: session.url })
  } catch (e) { return billingFail(res, e) }
}

// invoice.subscription moved under parent in newer API versions — read defensively.
function invoiceSubscriptionId(inv) {
  if (!inv) return null
  if (typeof inv.subscription === 'string') return inv.subscription
  if (inv.subscription && inv.subscription.id) return inv.subscription.id
  if (inv.parent && inv.parent.subscription_details && inv.parent.subscription_details.subscription) {
    return inv.parent.subscription_details.subscription
  }
  try { return inv.lines.data[0].subscription || null } catch (e) { return null }
}

async function handleEvent(event) {
  const obj = event.data && event.data.object
  switch (event.type) {
    case 'checkout.session.completed': {
      if (obj.subscription) {
        const stripe = getStripe()
        const sub = await stripe.subscriptions.retrieve(
          typeof obj.subscription === 'string' ? obj.subscription : obj.subscription.id)
        await syncSubscription(sub)
      }
      break
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      await syncSubscription(obj) // obj is a Subscription
      break
    case 'invoice.paid':
    case 'invoice.payment_succeeded': {
      const subId = invoiceSubscriptionId(obj)
      if (subId) { const stripe = getStripe(); await syncSubscription(await stripe.subscriptions.retrieve(subId)) }
      break
    }
    case 'invoice.payment_failed': {
      const subId = invoiceSubscriptionId(obj)
      if (subId) { const stripe = getStripe(); await syncSubscription(await stripe.subscriptions.retrieve(subId)) }
      else if (obj.customer) { await markPastDueByCustomer(typeof obj.customer === 'string' ? obj.customer : obj.customer.id) }
      break
    }
    default:
      break
  }
}

async function webhookHandler(req, res) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET
  if (!secret) { console.error('[billing] STRIPE_WEBHOOK_SECRET not set'); return res.status(503).send('billing_not_configured') }
  const sig = req.headers['stripe-signature']
  let event
  try {
    event = getStripe().webhooks.constructEvent(req.body, sig, secret) // req.body is the raw Buffer
  } catch (e) {
    console.error('[billing] webhook signature verification failed') // never log sig/secret/body
    return res.status(400).send('invalid signature')
  }
  const pool = auth.getPool()
  try {
    if (pool) {
      const seen = await pool.query('SELECT 1 FROM stripe_events WHERE event_id = $1', [event.id])
      if (seen.rows.length) return res.status(200).json({ received: true, duplicate: true })
    }
    await handleEvent(event)
    if (pool) await pool.query(
      'INSERT INTO stripe_events(event_id, type) VALUES($1,$2) ON CONFLICT DO NOTHING', [event.id, event.type])
  } catch (e) {
    console.error('[billing] handler error for ' + event.type + ':', e.message)
    return res.status(500).send('handler error') // let Stripe retry (event not yet recorded)
  }
  return res.status(200).json({ received: true })
}

// ── Emails (existing Resend setup via auth.js) ────────────────────────────────
function emailLink() { return APP_URL + '/?account=1' }
async function sendTrialEndingEmail(to) {
  const { html, text } = auth.emailShell('Your ContractsCompare trial ends soon',
    'Your 30-day free trial ends in about a week. Subscribe in My Account to keep full AI analysis — no interruption.',
    'Open My Account', emailLink())
  return auth.sendEmail(to, 'Your ContractsCompare trial ends soon', html, text)
}
async function sendTrialEndedEmail(to) {
  const { html, text } = auth.emailShell('Your ContractsCompare trial has ended',
    'Your free trial has ended. Subscribe in My Account to continue using AI analysis. The free comparison tool stays free.',
    'Subscribe in My Account', emailLink())
  return auth.sendEmail(to, 'Your ContractsCompare trial has ended', html, text)
}
async function sendPaymentFailedEmail(to) {
  const { html, text } = auth.emailShell('Your ContractsCompare payment failed',
    'We could not process your latest payment. Please update your card in My Account → Manage billing to keep your subscription active.',
    'Manage billing', emailLink())
  return auth.sendEmail(to, 'Action needed: ContractsCompare payment failed', html, text)
}

// Claim the dedup row first (so overlapping runs never double-send); send; on
// failure release the claim so the next run retries. Returns true if sent.
async function sendOnce(userId, kind, sendFn) {
  const pool = auth.getPool()
  if (!pool) return false
  try {
    const ins = await pool.query(
      'INSERT INTO billing_emails(user_id, kind) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING user_id',
      [userId, kind])
    if (!ins.rows.length) return false // already sent
    const ok = await sendFn()
    if (!ok) await pool.query('DELETE FROM billing_emails WHERE user_id = $1 AND kind = $2', [userId, kind])
    return ok
  } catch (e) { console.error('[billing] sendOnce error:', e.message); return false }
}

async function runBillingEmailJob() {
  const pool = auth.getPool()
  if (!pool || !auth.isDbReady()) return { skipped: true }
  const out = { trial_ending: 0, trial_ended: 0, payment_failed: 0 }
  try {
    const ending = await pool.query(
      "SELECT id, email FROM users WHERE plan = 'trial' AND email_verified_at IS NOT NULL " +
      "AND trial_ends_at > now() AND trial_ends_at <= now() + interval '7 days' " +
      "AND id NOT IN (SELECT user_id FROM billing_emails WHERE kind = 'trial_ending')")
    for (const u of ending.rows) if (await sendOnce(u.id, 'trial_ending', () => sendTrialEndingEmail(u.email))) out.trial_ending++

    const ended = await pool.query(
      "SELECT id, email FROM users WHERE plan IN ('trial','expired') AND email_verified_at IS NOT NULL " +
      "AND trial_ends_at IS NOT NULL AND trial_ends_at <= now() AND stripe_subscription_id IS NULL " +
      "AND id NOT IN (SELECT user_id FROM billing_emails WHERE kind = 'trial_ended')")
    for (const u of ended.rows) if (await sendOnce(u.id, 'trial_ended', () => sendTrialEndedEmail(u.email))) out.trial_ended++

    const failed = await pool.query(
      "SELECT id, email, current_period_end FROM users WHERE subscription_status = 'past_due'")
    for (const u of failed.rows) {
      const kind = 'payment_failed:' + (u.current_period_end ? new Date(u.current_period_end).getTime() : 'na')
      if (await sendOnce(u.id, kind, () => sendPaymentFailedEmail(u.email))) out.payment_failed++
    }
  } catch (e) { console.error('[billing] email job error:', e.message) }
  return out
}

let _jobTimer = null
function startEmailJob() {
  if (_jobTimer) return
  const kick = setTimeout(() => { runBillingEmailJob().catch(() => {}) }, 60 * 1000)
  if (kick.unref) kick.unref()
  _jobTimer = setInterval(() => { runBillingEmailJob().catch(() => {}) }, 24 * 3600 * 1000)
  if (_jobTimer.unref) _jobTimer.unref()
}

// ── Mount ─────────────────────────────────────────────────────────────────────
// MUST be mounted BEFORE the global express.json parser so the webhook can read the
// raw body for signature verification.
function mountBilling(app) {
  const express = require('express')
  const router = express.Router()
  router.post('/webhook', express.raw({ type: '*/*', limit: '1mb' }), webhookHandler)
  const jsonP = express.json({ limit: '10kb' })
  router.post('/checkout', jsonP, checkoutHandler)
  router.post('/portal', jsonP, portalHandler)
  app.use('/api/billing', router)

  if (liveKeyPresent()) {
    console.error('[billing] LIVE Stripe key detected — endpoints will refuse. This build is TEST MODE ONLY.')
  } else {
    const cfg = requiredConfig()
    if (!cfg.ok) console.warn('[billing] not fully configured — missing: ' + cfg.missing.join(', ') + ' (endpoints return 503)')
    else console.log('[billing] configured (test mode)')
    // Flag any present-but-malformed price id up front (value is never logged).
    for (const tier of PLAN_TIERS) {
      const v = priceFor(tier)
      if (v && !isValidPriceId(v)) {
        console.error('[billing] STRIPE_PRICE_' + tier.toUpperCase() +
          ' is not a Stripe Price id (must start with "price_")' +
          (String(v).startsWith('prod_') ? ' — it is a Product id' : '') +
          '; checkout for this plan will return billing_misconfigured until fixed')
      }
    }
  }
}

module.exports = {
  mountBilling, startEmailJob, runBillingEmailJob,
  // pure / testable
  planTierFromPriceId, mapStatusToPlan, subPeriodEnd, subPriceId,
  buildUserUpdateFromSubscription, requiredConfig, foundingAllowed, liveKeyPresent,
  isValidPriceId,
  // webhook internals (exported for tests)
  verifyWebhookSignature: (raw, sig, secret) => getStripe().webhooks.constructEvent(raw, sig, secret),
  webhookHandler, handleEvent, syncSubscription
}
