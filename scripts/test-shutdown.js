// Integration test for graceful shutdown (scripts/test-shutdown.js).
//   node scripts/test-shutdown.js
// Spawns the server, records one stat, sends SIGTERM, and asserts it: logs the
// graceful-shutdown lines, flushes stats to DATA_DIR, and exits 0 (never SIGKILL).
//
// POSIX only — Windows' process.kill('SIGTERM') hard-terminates the child without
// delivering a catchable signal, so the handler can't be exercised there; the test
// skips (exit 0) on win32. It runs for real on the Linux deploy target.

const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

if(process.platform === 'win32'){
  console.log('  SKIP graceful-shutdown test (win32 cannot deliver a catchable SIGTERM)')
  process.exit(0)
}

const PORT = 3977
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-shutdown-'))
const serverPath = path.join(__dirname, '..', 'server.js')

let out = ''
const child = spawn(process.execPath, [serverPath], {
  env: Object.assign({}, process.env, { PORT: String(PORT), DATA_DIR: dataDir }),
  stdio: ['ignore', 'pipe', 'pipe']
})
child.stdout.on('data', d => { out += d.toString() })
child.stderr.on('data', d => { out += d.toString() })

function fail(msg){ console.log('  FAIL ' + msg); try { child.kill('SIGKILL') } catch(e){} process.exit(1) }

function waitFor(pred, timeoutMs, onOk, onTimeout){
  const start = Date.now()
  ;(function poll(){
    if(pred()) return onOk()
    if(Date.now() - start > timeoutMs) return onTimeout()
    setTimeout(poll, 100)
  })()
}

// 1) Wait for boot.
waitFor(() => /running on port/.test(out), 10000, afterBoot,
  () => fail('server did not start within 10s'))

function afterBoot(){
  // 2) Record one stat so there is something to flush.
  const req = http.request(
    { host: 'localhost', port: PORT, path: '/api/event', method: 'POST',
      headers: { 'Content-Type': 'application/json' } },
    (res) => { res.resume(); res.on('end', sendTerm) })
  req.on('error', () => sendTerm())
  req.end(JSON.stringify({ name: 'page_load' }))
}

function sendTerm(){
  // 3) SIGTERM and assert a clean, timely exit.
  const killedAt = Date.now()
  child.kill('SIGTERM')
  child.on('exit', (code, signal) => {
    const took = Date.now() - killedAt
    let passed = 0, failed = 0
    const check = (name, cond) => { if(cond){ passed++; console.log('  PASS ' + name) }
      else { failed++; console.log('  FAIL ' + name) } }

    check('exited with code 0', code === 0)
    check('not killed by a signal (no SIGKILL)', signal === null)
    check('logged shutdown received', /\[shutdown\] SIGTERM received/.test(out))
    check('logged clean exit', /\[shutdown\] clean exit/.test(out))
    check('exited within 10s', took < 10000)
    let statsOk = false
    try { statsOk = fs.existsSync(path.join(dataDir, 'stats.json')) } catch(e){}
    check('flushed stats.json to DATA_DIR', statsOk)

    try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch(e){}
    console.log('\n' + passed + ' passed, ' + failed + ' failed')
    process.exit(failed ? 1 : 0)
  })
  setTimeout(() => fail('did not exit within 11s of SIGTERM'), 11000)
}
