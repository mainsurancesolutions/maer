// Integration smoke test for the accounts backend (Phase 3b).
//
// Runs against a locally running server (default http://localhost:3000; override
// with TEST_BASE_URL). Exercises: signup, duplicate signup, verify, me, logout,
// login, forgot, reset, and re-login with the new password.
//
// Tokens are emailed and only their hashes are stored, so this test needs the
// server started with AUTH_TEST_MODE=1 AND NODE_ENV=development (the token echo is
// hard-disabled in production and whenever NODE_ENV is unset). Example:
//   DATABASE_URL=postgres://... NODE_ENV=development AUTH_TEST_MODE=1 node server.js
//   node scripts/test-auth.js
//
// If Postgres is unavailable the auth endpoints return 503; this script detects
// that, reports it clearly, and exits 0 (the free tool is unaffected by design).

const BASE = (process.env.TEST_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '')

let passed = 0, failed = 0
function ok(name){ passed++; console.log('  PASS ' + name) }
function bad(name, detail){ failed++; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')) }

// Minimal cookie jar: capture Set-Cookie, resend as Cookie.
let cookie = null
function captureCookie(res){
  const sc = res.headers.get('set-cookie')
  if(sc){
    const m = /cc_session=([^;]*)/.exec(sc)
    if(m){ cookie = m[1] === '' ? null : ('cc_session=' + m[1]) }
    // A cleared cookie (logout) sets an empty value / past expiry.
    if(/cc_session=;|cc_session=deleted/i.test(sc)) cookie = null
  }
}
async function call(method, path, body, withCookie){
  const headers = {}
  if(body !== undefined) headers['Content-Type'] = 'application/json'
  if(withCookie && cookie) headers['Cookie'] = cookie
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual'
  })
  captureCookie(res)
  let json = null
  try { json = await res.json() } catch(e) { json = null }
  return { status: res.status, json }
}

async function main(){
  console.log('Auth backend test against ' + BASE)

  // Unique email per run (local part only is enough; never printed in full elsewhere).
  const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  const email = 'cc_test_' + stamp + '@example.com'
  const password = 'Sufficiently-Long-Pw-1'
  const newPassword = 'Another-Long-Password-2'

  // Reachability + DB availability probe.
  let probe
  try {
    probe = await call('POST', '/api/auth/signup', { email, password })
  } catch(e) {
    console.log('\nCould not reach the server at ' + BASE + ' (' + e.message + ').')
    console.log('Start it first:  DATABASE_URL=... AUTH_TEST_MODE=1 node server.js')
    return 2
  }

  if(probe.status === 503){
    console.log('\nPostgres is not available locally — auth endpoints returned 503.')
    console.log('This is the designed fallback: the free tool still runs; auth is disabled.')
    console.log('Verified: server reachable, /api/auth/* wired, 503 returned without DB.')
    console.log('To run the full flow, start the server with a reachable DATABASE_URL and')
    console.log('AUTH_TEST_MODE=1, then re-run this script.')
    return 0
  }

  // ── Full flow (DB present) ──
  if(probe.status === 200 && probe.json && probe.json.ok){ ok('signup -> 200 generic') }
  else { bad('signup', 'status ' + probe.status + ' ' + JSON.stringify(probe.json)) }

  const verifyToken = probe.json && probe.json._token
  if(!verifyToken){
    console.log('\nSignup succeeded but no _token was returned.')
    console.log('Start the server with AUTH_TEST_MODE=1 (non-production) so the harness')
    console.log('can read verify/reset tokens. Stopping after the no-enumeration checks.')
  }

  // Duplicate signup → same generic 200, no enumeration.
  const dup = await call('POST', '/api/auth/signup', { email, password })
  if(dup.status === 200 && dup.json && dup.json.ok) ok('duplicate signup -> 200 generic')
  else bad('duplicate signup', 'status ' + dup.status)

  // login before verify, CORRECT password → distinct 403 email_unverified (not 401).
  const preLogin = await call('POST', '/api/auth/login', { email, password })
  if(preLogin.status === 403 && preLogin.json && preLogin.json.code === 'email_unverified')
    ok('login before verify -> 403 email_unverified')
  else bad('login before verify', 'status ' + preLogin.status + ' ' + JSON.stringify(preLogin.json))

  // login before verify, WRONG password → generic 401 (no email_unverified leak).
  const preWrong = await call('POST', '/api/auth/login', { email, password: 'wrong-but-long-enough' })
  if(preWrong.status === 401 && !(preWrong.json && preWrong.json.code))
    ok('wrong password before verify -> 401 generic')
  else bad('wrong password before verify', 'status ' + preWrong.status)

  if(!verifyToken){ return summary() }

  // verify → sets session cookie.
  const ver = await call('POST', '/api/auth/verify', { token: verifyToken }, true)
  if(ver.status === 200 && ver.json && ver.json.ok && cookie) ok('verify -> 200 + session cookie')
  else bad('verify', 'status ' + ver.status + ' cookie=' + !!cookie)

  // me (authenticated) → trial plan, ~30 days left.
  const me1 = await call('GET', '/api/auth/me', undefined, true)
  if(me1.status === 200 && me1.json && me1.json.email === email &&
     me1.json.plan === 'trial' && me1.json.days_left >= 29 && me1.json.days_left <= 30){
    ok('me -> trial, days_left=' + me1.json.days_left)
  } else {
    bad('me', 'status ' + me1.status + ' ' + JSON.stringify(me1.json))
  }

  // verify token is single-use.
  const verAgain = await call('POST', '/api/auth/verify', { token: verifyToken })
  if(verAgain.status === 400) ok('verify token single-use -> 400 on reuse')
  else bad('verify reuse', 'status ' + verAgain.status)

  // logout → clears cookie; me now 401.
  const out = await call('POST', '/api/auth/logout', {}, true)
  const meAfter = await call('GET', '/api/auth/me', undefined, true)
  if(out.status === 200 && meAfter.status === 401) ok('logout -> me 401')
  else bad('logout', 'logout ' + out.status + ' me ' + meAfter.status)

  // login with correct password (now verified) → ok + cookie.
  const login = await call('POST', '/api/auth/login', { email, password }, true)
  if(login.status === 200 && login.json && login.json.ok && cookie) ok('login -> 200 + cookie')
  else bad('login', 'status ' + login.status)

  // wrong password → generic 401.
  const wrong = await call('POST', '/api/auth/login', { email, password: 'wrong-but-long-enough' })
  if(wrong.status === 401) ok('login wrong password -> 401')
  else bad('login wrong password', 'status ' + wrong.status)

  // forgot → always 200; grab reset token (test mode).
  const forgot = await call('POST', '/api/auth/forgot', { email })
  if(forgot.status === 200 && forgot.json && forgot.json.ok) ok('forgot -> 200 generic')
  else bad('forgot', 'status ' + forgot.status)
  const resetToken = forgot.json && forgot.json._token

  // forgot for unknown account → still 200 (no enumeration).
  const forgotUnknown = await call('POST', '/api/auth/forgot', { email: 'cc_nope_' + stamp + '@example.com' })
  if(forgotUnknown.status === 200) ok('forgot unknown -> 200 generic')
  else bad('forgot unknown', 'status ' + forgotUnknown.status)

  if(resetToken){
    const reset = await call('POST', '/api/auth/reset', { token: resetToken, password: newPassword })
    if(reset.status === 200 && reset.json && reset.json.ok) ok('reset -> 200')
    else bad('reset', 'status ' + reset.status)

    // Old password should now fail, new password should work.
    const oldPwLogin = await call('POST', '/api/auth/login', { email, password })
    if(oldPwLogin.status === 401) ok('old password rejected after reset')
    else bad('old password after reset', 'status ' + oldPwLogin.status)

    const newPwLogin = await call('POST', '/api/auth/login', { email, password: newPassword }, true)
    if(newPwLogin.status === 200 && newPwLogin.json && newPwLogin.json.ok) ok('login with new password -> 200')
    else bad('login new password', 'status ' + newPwLogin.status)
  } else {
    console.log('  (no reset _token returned — skipping reset checks)')
  }

  // ── Email-verification recovery (new paths) ──
  const stamp2 = Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  const email2 = 'cc_unv_' + stamp2 + '@example.com'
  const pw2 = 'Unverified-User-Pw-1'
  const pw2b = 'Unverified-User-Pw-2'

  const su2 = await call('POST', '/api/auth/signup', { email: email2, password: pw2 })
  if(su2.status === 200 && su2.json && su2.json.ok) ok('second signup (unverified) -> 200')
  else bad('second signup', 'status ' + su2.status)

  // Unverified login, correct password → 403 email_unverified.
  const unv = await call('POST', '/api/auth/login', { email: email2, password: pw2 })
  if(unv.status === 403 && unv.json && unv.json.code === 'email_unverified')
    ok('unverified login -> 403 email_unverified')
  else bad('unverified login', 'status ' + unv.status + ' ' + JSON.stringify(unv.json))

  // Resend: identical generic 200 whether the account exists or not.
  const rsUnknown = await call('POST', '/api/auth/resend-verification',
    { email: 'cc_none_' + stamp2 + '@example.com' })
  if(rsUnknown.status === 200 && rsUnknown.json && rsUnknown.json.ok)
    ok('resend unknown -> 200 generic')
  else bad('resend unknown', 'status ' + rsUnknown.status)

  const rsReal = await call('POST', '/api/auth/resend-verification', { email: email2 })
  if(rsReal.status === 200 && rsReal.json && rsReal.json.ok)
    ok('resend unverified -> 200 generic')
  else bad('resend unverified', 'status ' + rsReal.status)

  // Per-IP resend cap is 3/hour. This block makes resend calls 3 (ok) then 4 (429).
  const rs3 = await call('POST', '/api/auth/resend-verification',
    { email: 'cc_none2_' + stamp2 + '@example.com' })
  const rs4 = await call('POST', '/api/auth/resend-verification',
    { email: 'cc_none3_' + stamp2 + '@example.com' })
  if(rs3.status === 200 && rs4.status === 429) ok('resend rate limit -> 4th call is 429')
  else bad('resend rate limit', 'rs3 ' + rs3.status + ' rs4 ' + rs4.status)

  // Reset also verifies: forgot + reset on the still-unverified account, then login
  // succeeds and the account has a fresh ~30-day trial.
  const fg2 = await call('POST', '/api/auth/forgot', { email: email2 })
  const resetTok2 = fg2.json && fg2.json._token
  if(resetTok2){
    const rst2 = await call('POST', '/api/auth/reset', { token: resetTok2, password: pw2b })
    if(rst2.status === 200 && rst2.json && rst2.json.ok) ok('reset (unverified) -> 200')
    else bad('reset unverified', 'status ' + rst2.status)

    const login2 = await call('POST', '/api/auth/login', { email: email2, password: pw2b }, true)
    if(login2.status === 200 && login2.json && login2.json.ok)
      ok('login after reset (now verified) -> 200')
    else bad('login after reset', 'status ' + login2.status)

    const me2 = await call('GET', '/api/auth/me', undefined, true)
    if(me2.status === 200 && me2.json && me2.json.plan === 'trial' &&
       me2.json.days_left >= 29 && me2.json.days_left <= 30)
      ok('reset started trial, days_left=' + me2.json.days_left)
    else bad('me after reset', 'status ' + me2.status + ' ' + JSON.stringify(me2.json))
  } else {
    console.log('  (no reset _token for email2 — skipping reset-verifies checks)')
  }

  // Admin "Mark verified" — only when TEST_ADMIN_TOKEN (== server STATS_TOKEN) is
  // provided to the harness. Creates a fresh unverified user, marks it verified via
  // the admin form, then confirms it can log in.
  const adminToken = process.env.TEST_ADMIN_TOKEN
  if(adminToken){
    const email3 = 'cc_adm_' + stamp2 + '@example.com'
    const pw3 = 'Admin-Verified-Pw-12'
    await call('POST', '/api/auth/signup', { email: email3, password: pw3 })
    const page = await fetch(BASE + '/admin/users?token=' + encodeURIComponent(adminToken))
    const htmlTxt = await page.text()
    // email3 was created last → it is the first (newest) row; take the first form's
    // user_id and the page csrf nonce.
    const uidM = /name="user_id" value="([^"]+)"/.exec(htmlTxt)
    const csrfM = /name="csrf" value="([^"]+)"/.exec(htmlTxt)
    if(uidM && csrfM){
      const body = new URLSearchParams({ token: adminToken, csrf: csrfM[1],
        user_id: uidM[1], action: 'mark_verified' })
      const act = await fetch(BASE + '/admin/users/action', {
        method: 'POST', redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString() })
      const login3 = await call('POST', '/api/auth/login', { email: email3, password: pw3 }, true)
      if((act.status === 302 || act.status === 200) &&
         login3.status === 200 && login3.json && login3.json.ok)
        ok('admin mark_verified -> user can log in')
      else bad('admin mark_verified', 'act ' + act.status + ' login ' + login3.status)
    } else {
      bad('admin mark_verified', 'could not parse user_id/csrf from /admin/users')
    }
  } else {
    console.log('  (TEST_ADMIN_TOKEN not set — skipping admin mark_verified check)')
  }

  return summary()
}

function summary(){
  console.log('\n' + passed + ' passed, ' + failed + ' failed')
  return failed ? 1 : 0
}

// Set exitCode and let the event loop drain (fetch keep-alive sockets close on their
// own idle timeout). Avoids a forced process.exit() racing socket teardown, which can
// trip a libuv assertion on Windows.
main()
  .then((code) => { process.exitCode = code })
  .catch((e) => { console.error('Test run error:', e.message); process.exitCode = 2 })
