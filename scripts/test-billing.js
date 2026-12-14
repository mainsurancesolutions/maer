// Unit tests for Stripe billing (billing.js). Offline — no live Stripe, no DB.
//   node scripts/test-billing.js
// Covers: webhook signature rejection, webhook idempotency, and subscription
// state transitions. Uses a TEST key and a mocked DB pool.

// Test env MUST be set before requiring billing.js (getStripe reads these).
process.env.STRIPE_SECRET_KEY = 'sk_test_dummy'
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_testsecret'
process.env.STRIPE_PRICE_ANNUAL = 'price_annual'
process.env.STRIPE_PRICE_MONTHLY = 'price_monthly'
process.env.STRIPE_PRICE_FOUNDING = 'price_founding'

const Stripe = require('stripe')
const stripe = Stripe('sk_test_dummy')
const auth = require('../auth')
const billing = require('../billing')

let passed = 0, failed = 0
function ok(n){ passed++; console.log('  PASS ' + n) }
function bad(n, d){ failed++; console.log('  FAIL ' + n + (d ? ' — ' + d : '')) }
function check(n, c, d){ c ? ok(n) : bad(n, d) }

// ── Mock DB pool (in place of auth.getPool) ─────────────────────────────────
function makePool() {
  const events = new Set()
  const updates = []
  return {
    events, updates,
    query: async (sql, params) => {
      if (/SELECT 1 FROM stripe_events/.test(sql)) {
        return { rows: events.has(params[0]) ? [{ one: 1 }] : [] }
      }
      if (/INSERT INTO stripe_events/.test(sql)) { events.add(params[0]); return { rows: [{ event_id: params[0] }] } }
      if (/UPDATE users SET/.test(sql)) { updates.push({ sql, params }); return { rows: [], rowCount: 1 } }
      return { rows: [] }
    }
  }
}
let pool = makePool()
auth.getPool = () => pool
auth.isDbReady = () => true

function makeRes() {
  const r = { statusCode: 200, body: null }
  r.status = (c) => { r.statusCode = c; return r }
  r.json = (o) => { r.body = o; return r }
  r.send = (o) => { r.body = o; return r }
  return r
}
function sub(status, priceId, id) {
  return {
    id: id || 'sub_1', status, customer: 'cus_1',
    current_period_end: 1893456000, // 2030-01-01
    items: { data: [{ price: { id: priceId }, current_period_end: 1893456000 }] }
  }
}
function signedReq(eventObj) {
  const payload = JSON.stringify(eventObj)
  const header = stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_testsecret' })
  return { headers: { 'stripe-signature': header }, body: Buffer.from(payload) }
}

(async () => {
  // ── 1. Webhook signature verification ─────────────────────────────────────
  console.log('Webhook signature:')
  const evt = { id: 'evt_sig', type: 'customer.subscription.updated', data: { object: sub('active', 'price_monthly') } }
  const good = signedReq(evt)
  let okSig = false
  try { const e = billing.verifyWebhookSignature(good.body, good.headers['stripe-signature'], 'whsec_testsecret'); okSig = e.id === 'evt_sig' } catch (e) { okSig = false }
  check('valid signature verifies', okSig)

  let rejected = false
  try { billing.verifyWebhookSignature(good.body, good.headers['stripe-signature'], 'whsec_WRONG') } catch (e) { rejected = true }
  check('wrong secret is rejected', rejected)

  let rejected2 = false
  try { billing.verifyWebhookSignature(good.body, 't=1,v1=deadbeef', 'whsec_testsecret') } catch (e) { rejected2 = true }
  check('forged signature header is rejected', rejected2)

  // A rejected webhook must return HTTP 400 and NOT touch the DB.
  pool = makePool()
  const badRes = makeRes()
  await billing.webhookHandler({ headers: { 'stripe-signature': 'bad' }, body: Buffer.from('{}') }, badRes)
  check('webhookHandler returns 400 on bad signature', badRes.statusCode === 400, 'got ' + badRes.statusCode)
  check('no DB writes on bad signature', pool.updates.length === 0 && pool.events.size === 0)

  // ── 2. Idempotency ────────────────────────────────────────────────────────
  console.log('\nWebhook idempotency:')
  pool = makePool()
  const e1 = { id: 'evt_dup', type: 'customer.subscription.updated', data: { object: sub('active', 'price_monthly') } }
  const r1 = makeRes(); await billing.webhookHandler(signedReq(e1), r1)
  check('first delivery processed (200)', r1.statusCode === 200 && r1.body && r1.body.received === true)
  check('first delivery applied one UPDATE', pool.updates.length === 1, 'updates=' + pool.updates.length)
  check('event id recorded', pool.events.has('evt_dup'))
  const r2 = makeRes(); await billing.webhookHandler(signedReq(e1), r2)
  check('duplicate delivery flagged', r2.statusCode === 200 && r2.body && r2.body.duplicate === true)
  check('duplicate applied NO further UPDATE', pool.updates.length === 1, 'updates=' + pool.updates.length)

  // ── 3. State transitions (pure mapping) ───────────────────────────────────
  console.log('\nSubscription state transitions:')
  check('active -> plan paid', billing.buildUserUpdateFromSubscription(sub('active', 'price_annual')).plan === 'paid')
  check('trialing -> plan paid', billing.buildUserUpdateFromSubscription(sub('trialing', 'price_monthly')).plan === 'paid')
  check('past_due -> plan paid (grace)', billing.buildUserUpdateFromSubscription(sub('past_due', 'price_monthly')).plan === 'paid')
  check('canceled -> plan expired', billing.buildUserUpdateFromSubscription(sub('canceled', 'price_monthly')).plan === 'expired')
  check('unpaid -> plan expired', billing.buildUserUpdateFromSubscription(sub('unpaid', 'price_monthly')).plan === 'expired')
  check('incomplete -> plan unchanged (null)', billing.buildUserUpdateFromSubscription(sub('incomplete', 'price_monthly')).plan === null)
  check('annual price -> tier annual', billing.planTierFromPriceId('price_annual') === 'annual')
  check('monthly price -> tier monthly', billing.planTierFromPriceId('price_monthly') === 'monthly')
  check('founding price -> tier founding', billing.planTierFromPriceId('price_founding') === 'founding')
  check('unknown price -> tier null', billing.planTierFromPriceId('price_other') === null)
  check('founding sets is_founding', billing.buildUserUpdateFromSubscription(sub('active', 'price_founding')).is_founding === true)
  check('current_period_end parsed to Date', billing.subPeriodEnd(sub('active', 'price_monthly')) instanceof Date)

  // Full webhook path writes the mapped state into the UPDATE params.
  pool = makePool()
  const r3 = makeRes()
  await billing.webhookHandler(signedReq({ id: 'evt_state', type: 'customer.subscription.updated', data: { object: sub('active', 'price_annual') } }), r3)
  const p = pool.updates[0] && pool.updates[0].params
  // params order: [$1 sub_id, $2 status, $3 tier, $4 period_end, $5 plan, $6 founding, $7 customer]
  check('webhook writes plan=paid', !!p && p[4] === 'paid', p && JSON.stringify(p[4]))
  check('webhook writes status=active', !!p && p[1] === 'active')
  check('webhook writes tier=annual', !!p && p[2] === 'annual')
  check('webhook writes customer id', !!p && p[6] === 'cus_1')

  // ── 4. Founding gating + live-key guard ───────────────────────────────────
  console.log('\nFounding gating + safety:')
  delete process.env.STRIPE_FOUNDING_ENABLED
  check('founding blocked when switch off', billing.foundingAllowed({ plan: 'founding' }) === false)
  process.env.STRIPE_FOUNDING_ENABLED = '1'
  delete process.env.FOUNDING_PROMO_CODE
  check('founding allowed when switch on', billing.foundingAllowed({}) === true)
  process.env.FOUNDING_PROMO_CODE = 'SECRET'
  check('founding needs matching promo', billing.foundingAllowed({ promo: 'nope' }) === false &&
    billing.foundingAllowed({ promo: 'SECRET' }) === true)
  check('requiredConfig passes with test env', billing.requiredConfig().ok === true)
  check('liveKeyPresent false for test key', billing.liveKeyPresent() === false)

  // ── 5. Price-id validation (guards the "No such price: prod_..." checkout bug) ─
  console.log('\nPrice id validation:')
  check('valid price id accepted', billing.isValidPriceId('price_1QabcXYZ') === true)
  check('product id rejected', billing.isValidPriceId('prod_VmfMD7dAZotA45') === false)
  check('empty string rejected', billing.isValidPriceId('') === false)
  check('undefined rejected', billing.isValidPriceId(undefined) === false)
  check('non-string rejected', billing.isValidPriceId(12345) === false)

  console.log('\n' + passed + ' passed, ' + failed + ' failed')
  process.exit(failed === 0 ? 0 : 1)
})().catch(e => { console.error('FATAL:', e.message); process.exit(1) })
