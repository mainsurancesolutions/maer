// Offline unit tests for the email-verification recovery helpers.
//   node scripts/test-verification.js
// Pure and in-memory: no server, no database, no network. Covers the per-account
// resend throttle (allowResend). The DB-backed paths (reset-verifies, unverified
// login 403, resend generic/rate-limit, admin verify) are exercised by the
// integration suite in scripts/test-auth.js against a running server with Postgres.

// Keep auth.js out of its production branches when required here.
process.env.NODE_ENV = process.env.NODE_ENV || 'test'
const auth = require('../auth')

let passed = 0, failed = 0
function check(name, cond){
  if(cond){ passed++; console.log('  PASS ' + name) }
  else { failed++; console.log('  FAIL ' + name) }
}

// allowResend: at most 3 per key per hour, 4th denied; distinct keys independent.
const k = 'unit-key-a'
check('resend 1st allowed', auth.allowResend(k) === true)
check('resend 2nd allowed', auth.allowResend(k) === true)
check('resend 3rd allowed', auth.allowResend(k) === true)
check('resend 4th denied', auth.allowResend(k) === false)
check('resend 5th still denied', auth.allowResend(k) === false)

const k2 = 'unit-key-b'
check('distinct key is independent', auth.allowResend(k2) === true)

console.log('\n' + passed + ' passed, ' + failed + ' failed')
process.exitCode = failed ? 1 : 0
