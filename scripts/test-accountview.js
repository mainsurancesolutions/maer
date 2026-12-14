// Offline unit tests for the My Account billing view (scripts/accountView.js).
//   node scripts/test-accountview.js
// Pure: no server, no DB, no DOM. Pins the behaviour the product requires —
// a trial user sees both Subscribe buttons + days left; a subscribed user sees
// Manage billing and never Subscribe.

const { computeAccountView } = require('./accountView')

let passed = 0, failed = 0
function check(name, cond){
  if(cond){ passed++; console.log('  PASS ' + name) }
  else { failed++; console.log('  FAIL ' + name) }
}

const future = new Date(Date.now() + 31 * 86400000).toISOString()
const past = new Date(Date.now() - 86400000).toISOString()

// 1. Trial user — the reported case. MUST show both Subscribe buttons + days left.
const trial = computeAccountView({ plan: 'trial', days_left: 31, trial_ends_at: future,
  subscription_status: null, has_stripe_customer: false })
check('trial: showSubscribe', trial.showSubscribe === true)
check('trial: showBilling', trial.showBilling === true)
check('trial: no manage', trial.showManage === false)
check('trial: status shows days left', trial.statusText === 'Trial: 31 days left')
check('trial: usage shown', trial.showUses === true)

// 1b. Trial user with an ORPHAN Stripe customer (failed/abandoned checkout) but no
//     subscription — Manage billing must NOT show; Subscribe still does.
const trialOrphan = computeAccountView({ plan: 'trial', days_left: 30, trial_ends_at: future,
  subscription_status: null, has_stripe_customer: true, has_subscription: false })
check('trial+orphan customer: no manage', trialOrphan.showManage === false)
check('trial+orphan customer: still subscribe', trialOrphan.showSubscribe === true)

// 2. Subscribed (Stripe active) — Manage billing, never Subscribe.
const paid = computeAccountView({ plan: 'paid', subscription_status: 'active',
  plan_tier: 'annual', has_stripe_customer: true, has_subscription: true })
check('paid: no subscribe', paid.showSubscribe === false)
check('paid: manage shown', paid.showManage === true)
check('paid: status active w/ tier', paid.statusText === 'Plan: Annual (active)')
check('paid: usage hidden', paid.showUses === false)

// 3. Manually marked paid (admin) — plan paid, no Stripe sub. The latent bug:
//    previously showed Subscribe + "Trial: 0 days left".
const manual = computeAccountView({ plan: 'paid', subscription_status: null,
  has_stripe_customer: false })
check('manual-paid: no subscribe', manual.showSubscribe === false)
check('manual-paid: status active', manual.statusText === 'Plan: (active)')
check('manual-paid: billing row hidden', manual.showBilling === false)

// 4. Past due — only Manage billing (fix the card), no Subscribe.
const pastDue = computeAccountView({ plan: 'paid', subscription_status: 'past_due',
  has_stripe_customer: true, has_subscription: true })
check('past_due: no subscribe', pastDue.showSubscribe === false)
check('past_due: manage shown', pastDue.showManage === true)
check('past_due: status fix card', pastDue.statusText === 'Payment failed — please update your card')

// 5. Expired trial — Subscribe shown so they can convert.
const expired = computeAccountView({ plan: 'expired', trial_ends_at: past,
  subscription_status: null, has_stripe_customer: false })
check('expired: showSubscribe', expired.showSubscribe === true)
check('expired: status ended', expired.statusText === 'Trial: ended')

// 6. Canceled subscription — Subscribe (resubscribe) and Manage both available.
const canceled = computeAccountView({ plan: 'expired', subscription_status: 'canceled',
  has_stripe_customer: true, has_subscription: true })
check('canceled: showSubscribe', canceled.showSubscribe === true)
check('canceled: manage shown', canceled.showManage === true)
check('canceled: status ended', canceled.statusText === 'Subscription ended')

// 7. Null/garbage input must not throw.
let threw = false
try { computeAccountView(null); computeAccountView(undefined); computeAccountView({}) }
catch(e){ threw = true }
check('null/empty input does not throw', threw === false)

console.log('\n' + passed + ' passed, ' + failed + ' failed')
process.exitCode = failed ? 1 : 0
