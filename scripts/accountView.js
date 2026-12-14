// Pure decision for the My Account billing controls. No DOM, no network — given the
// /api/auth/me user object it returns what the menu should show. Kept separate so it
// is unit-testable in Node (scripts/test-accountview.js) and shared verbatim by the
// browser (window.AccountView). Source of truth is `plan`; subscription_status only
// refines the display (past_due / ended), so a manually-marked-paid account (plan
// 'paid' with no Stripe subscription) is handled correctly too.
(function(root, factory){
  if(typeof module === 'object' && module.exports){ module.exports = factory() }
  else { root.AccountView = factory() }
})(typeof self !== 'undefined' ? self : this, function(){
  function planLabel(tier){
    if(tier === 'annual') return 'Annual'
    if(tier === 'monthly') return 'Monthly'
    if(tier === 'founding') return 'Founding'
    return ''
  }

  function computeAccountView(u){
    u = u || {}
    const sub = u.subscription_status || null
    const activeSub = sub === 'active' || sub === 'trialing'
    const pastDue = sub === 'past_due'
    const ended = sub === 'canceled' || sub === 'unpaid' || sub === 'incomplete_expired'
    // Paid = the access tier is paid, OR Stripe reports an active/trialing sub.
    const isPaid = u.plan === 'paid' || activeSub
    const trialEnded = !isPaid && (u.plan === 'expired' ||
      (u.trial_ends_at && new Date(u.trial_ends_at).getTime() <= Date.now()))
    const tierLabel = planLabel(u.plan_tier)

    // Status line (past_due is checked before isPaid: during grace plan is still
    // 'paid', but we want the "fix your card" message).
    let statusText
    if(pastDue){
      statusText = 'Payment failed — please update your card'
    } else if(isPaid){
      statusText = 'Plan: ' + (tierLabel ? tierLabel + ' ' : '') + '(active)'
    } else if(ended){
      statusText = 'Subscription ended'
    } else if(trialEnded){
      statusText = 'Trial: ended'
    } else {
      statusText = 'Trial: ' + (u.days_left != null ? u.days_left : 0) + ' days left'
    }

    // Controls. Subscribe shows for anyone not currently paying (trial, expired,
    // ended, none) — except during past_due, where only Manage billing shows so the
    // card can be fixed. Manage shows only once there is an actual subscription — NOT
    // merely a Stripe customer, which a failed/abandoned checkout can create for a
    // trial user. (has_subscription is preferred; fall back to the legacy flag.)
    const hasSub = (u.has_subscription !== undefined) ? !!u.has_subscription : !!u.has_stripe_customer
    const showSubscribe = !isPaid && !pastDue
    const showManage = hasSub
    const showBilling = showSubscribe || showManage
    const showUses = !isPaid // usage counter is a trial concept

    return { statusText, showSubscribe, showManage, showBilling, showUses }
  }

  return { computeAccountView, planLabel }
})
