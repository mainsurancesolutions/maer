// ContractsCompare Precedent Library — STAGING ingest (schema v2, family-aware).
//
// This tool ONLY writes to precedents/staging/. It NEVER writes precedents/index.json
// — promotion from staging to the live library is a separate, human-reviewed step.
//
// Sources: public SEC EDGAR filings only (full-text search + Archives). Every HTTP
// request carries the research User-Agent and the whole run is throttled to stay
// well under SEC's rate limit (<=5 requests/second). Terms are never guessed:
// structured fields are left null unless the filing states them explicitly.
//
// Usage:
//   node scripts/build-precedents.js            # pilot: up to 10 leases + 10 NDAs
//   node scripts/build-precedents.js --family commercial_lease --max 10
//   node scripts/build-precedents.js --family nda --max 5
//
const https = require('https')
const fs = require('fs')
const path = require('path')
const engine = require('../lib/precedents')

const USER_AGENT = 'ContractsCompare research kirk@rwpolicy.com'
const STAGING_DIR = path.join(__dirname, '..', 'precedents', 'staging')
const INDEX_PATH = path.join(__dirname, '..', 'precedents', 'index.json')
const DATE_START = '2019-01-01'
const DATE_END = '2024-12-31'
const REQUEST_SPACING_MS = 250 // ~4 req/s, safely under the 5/s cap
const MAX_CANDIDATES_PER_FAMILY = 36 // bound total fetches

// ── Family ingest configuration ──────────────────────────────────────────────
function markerCount(text, markers) {
  const l = text.toLowerCase()
  return markers.reduce((n, m) => n + (l.includes(m) ? 1 : 0), 0)
}

const FAMILY_CONFIG = {
  commercial_lease: {
    queries: ['"Lease Agreement"', '"Office Lease"', '"Agreement of Lease"', '"Deed of Lease"'],
    exhibitRe: /^EX-10/i,
    labelNoun: 'Commercial lease',
    // Must look like a real lease (Landlord/Tenant/Premises/Rent), not a mention.
    gate(text) {
      const hits = markerCount(text, ['landlord', 'tenant', 'premises', 'base rent',
        'minimum rent', 'term of this lease', 'demised'])
      if (hits < 3) return { ok: false, reason: 'not a lease (only ' + hits + ' markers)' }
      if (text.length < 3000) return { ok: false, reason: 'too short (' + text.length + ' chars)' }
      return { ok: true }
    }
  },
  nda: {
    queries: ['"Mutual Non-Disclosure Agreement"', '"Non-Disclosure Agreement"',
      '"Confidentiality Agreement"', '"Mutual Confidentiality Agreement"'],
    exhibitRe: /^EX-(10|99|2)/i,
    labelNoun: 'Confidentiality agreement',
    gate(text) {
      const l = text.toLowerCase()
      if (!l.includes('confidential information'))
        return { ok: false, reason: 'no "confidential information"' }
      const party = ['receiving party', 'disclosing party', 'recipient', 'the parties']
        .some(p => l.includes(p))
      if (!party) return { ok: false, reason: 'no disclosing/receiving party structure' }
      // Reject investor decks / press releases that merely mention an NDA.
      if (text.length < 1800) return { ok: false, reason: 'too short (' + text.length + ' chars)' }
      // Reject full merger agreements (huge) that only contain a confidentiality section.
      if (l.includes('agreement and plan of merger') && text.length > 120000)
        return { ok: false, reason: 'merger agreement, not a standalone NDA' }
      return { ok: true }
    }
  }
}

// ── HTTP (polite, throttled, retrying) ───────────────────────────────────────
function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

function rawFetch(url) {
  return new Promise((resolve, reject) => {
    https.get(url, {
      headers: { 'User-Agent': USER_AGENT, 'Accept': '*/*',
        'Accept-Encoding': 'identity' },
      timeout: 30000
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return rawFetch(res.headers.location).then(resolve).catch(reject)
      }
      if (res.statusCode !== 200) { res.resume(); return resolve({ __status: res.statusCode }) }
      let data = ''
      res.on('data', c => data += c)
      res.on('end', () => { try { resolve(JSON.parse(data)) } catch (e) { resolve(data) } })
    }).on('error', reject).on('timeout', function () { this.destroy(); reject(new Error('timeout')) })
  })
}

let _lastReq = 0
let _rateLimitHits = 0
async function fetchUrl(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const wait = Math.max(0, _lastReq + REQUEST_SPACING_MS - Date.now())
    if (wait) await sleep(wait)
    _lastReq = Date.now()
    let r
    try { r = await rawFetch(url) }
    catch (e) { if (attempt < 2) { await sleep(1000); continue } return { __error: e.message } }
    if (r && (r.__status === 503 || r.__status === 429)) {
      _rateLimitHits++
      await sleep(1500 * (attempt + 1)); continue
    }
    return r
  }
  return { __status: 503 }
}

// ── HTML -> text ─────────────────────────────────────────────────────────────
function decodeEntities(t) {
  return t
    .replace(/&#8220;|&#147;|&ldquo;/g, '"').replace(/&#8221;|&#148;|&rdquo;/g, '"')
    .replace(/&#8216;|&lsquo;/g, "'").replace(/&#8217;|&rsquo;/g, "'")
    .replace(/&#160;|&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (m, d) => String.fromCharCode(parseInt(d, 10)))
    .replace(/&[a-z]+;/g, ' ')
}
function htmlToText(html) {
  return decodeEntities(String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

// Locate a clause of `clauseType` within cleaned text using the family's signal
// phrases (highest-weight phrase first). Returns an excerpt (<=1200) or null.
function extractClauseExcerpt(cleanText, family, clauseType) {
  const signals = (engine.SIGNALS_BY_FAMILY[family] || {})[clauseType] || []
  const phrases = signals.slice().sort((a, b) => b[1] - a[1]).map(x => x[0])
  const lower = cleanText.toLowerCase()
  for (const p of phrases) {
    const idx = lower.indexOf(p)
    if (idx === -1) continue
    const start = Math.max(0, idx - 80)
    const end = Math.min(cleanText.length, idx + 1400)
    let ex = cleanText.substring(start, end).trim()
    const lastPeriod = ex.lastIndexOf('. ')
    if (lastPeriod > 400) ex = ex.substring(0, lastPeriod + 1)
    if (ex.length < 200) continue
    return ex.substring(0, 1200)
  }
  return null
}

// ── EDGAR full-text search ───────────────────────────────────────────────────
async function searchCandidates(family) {
  const cfg = FAMILY_CONFIG[family]
  const seen = new Set()
  const candidates = []
  for (const q of cfg.queries) {
    for (const from of [0, 10, 20]) {
      if (candidates.length >= MAX_CANDIDATES_PER_FAMILY) break
      const url = 'https://efts.sec.gov/LATEST/search-index?q=' + encodeURIComponent(q) +
        '&forms=10-K,10-Q,8-K,S-1,S-4,S-11' +
        '&dateRange=custom&startdt=' + DATE_START + '&enddt=' + DATE_END +
        '&from=' + from
      const r = await fetchUrl(url)
      const hits = (r && r.hits && r.hits.hits) || []
      if (!hits.length) break
      for (const h of hits) {
        const src = h._source || {}
        const fileType = src.file_type || ''
        if (!cfg.exhibitRe.test(fileType)) continue
        if (seen.has(h._id)) continue
        seen.add(h._id)
        const adsh = (h._id.split(':')[0] || '')
        const fn = h._id.split(':')[1] || ''
        const cik = (src.ciks && src.ciks[0]) || ''
        const cikNum = parseInt(cik, 10)
        if (!cikNum || !fn) continue
        candidates.push({
          id: h._id,
          url: 'https://www.sec.gov/Archives/edgar/data/' + cikNum + '/' +
            adsh.replace(/-/g, '') + '/' + fn,
          fileType,
          form: Array.isArray(src.root_forms) ? src.root_forms[0] : (src.form || null),
          fileDate: src.file_date || null,
          filer: ((src.display_names || [])[0] || '').replace(/\s*\(CIK[^)]*\)\s*$/i, '').trim(),
          cik: cikNum, query: q
        })
        if (candidates.length >= MAX_CANDIDATES_PER_FAMILY) break
      }
    }
  }
  return candidates
}

function slug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
}

// ── Ingest one family into staging ───────────────────────────────────────────
async function ingestFamily(family, maxRecords) {
  const cfg = FAMILY_CONFIG[family]
  const taxonomy = engine.taxonomyFor(family)
  const stats = {
    family, candidates: 0, fetched: 0, accepted: 0, rejected: 0,
    rejections: {}, fetchErrors: 0, parseFailures: 0,
    clauseCounts: Object.fromEntries(taxonomy.map(t => [t, 0])),
    clausesPerRecord: []
  }
  const records = []
  const idSeen = new Set()

  console.log('\n=== Ingesting family: ' + family + ' (target up to ' + maxRecords + ') ===')
  const candidates = await searchCandidates(family)
  stats.candidates = candidates.length
  console.log('  candidate exhibits found: ' + candidates.length)

  for (const c of candidates) {
    if (records.length >= maxRecords) break
    stats.fetched++
    const doc = await fetchUrl(c.url)
    if (doc && doc.__error) { stats.fetchErrors++; continue }
    if (doc && doc.__status) { if (doc.__status === 503 || doc.__status === 429) stats.fetchErrors++; continue }
    if (typeof doc !== 'string' || doc.length < 1000) { stats.parseFailures++; continue }

    const text = htmlToText(doc)
    if (!text || text.length < 800) { stats.parseFailures++; continue }

    const gate = cfg.gate(text)
    if (!gate.ok) {
      stats.rejected++
      stats.rejections[gate.reason] = (stats.rejections[gate.reason] || 0) + 1
      continue
    }

    // Extract clauses by this family's taxonomy.
    const clauses = {}
    for (const clauseType of taxonomy) {
      const ex = extractClauseExcerpt(text, family, clauseType)
      if (!ex) continue
      const clause = { excerpt: ex, terms: null }
      // M&A indemnity terms extraction wired in (not used by lease/NDA, but ready).
      if (family === 'ma' && clauseType === 'indemnification') {
        const terms = engine.extractIndemnityTerms(ex)
        clause.terms = engine.hasAnyTerm(terms) ? terms : null
      }
      clauses[clauseType] = clause
      stats.clauseCounts[clauseType]++
    }
    const clauseKeys = Object.keys(clauses)
    if (!clauseKeys.length) {
      stats.rejected++
      stats.rejections['no clauses extracted'] = (stats.rejections['no clauses extracted'] || 0) + 1
      continue
    }

    const year = c.fileDate ? parseInt(c.fileDate.slice(0, 4), 10) : null
    let id = family.replace('commercial_', '') + '-' + slug(c.filer || c.cik) + '-' + (year || 'x')
    let n = 2
    let base = id
    while (idSeen.has(id)) { id = base + '-' + n; n++ }
    idSeen.add(id)

    records.push({
      id,
      label: cfg.labelNoun + (year ? ', ' + year : '') + (c.filer ? ' (' + c.filer + ')' : ''),
      contract_family: family,
      company: c.filer || null,
      buyer: null,
      year,
      industry: null,
      deal_size_mm: null,
      deal_type: null,
      has_rwi: null,
      source_url: c.url,
      source_form: c.fileType || c.form || null,
      filing_date: c.fileDate,
      source_type: 'SEC EDGAR',
      license: 'SEC EDGAR public filing (public record)',
      reviewed: false,
      clauses
    })
    stats.accepted++
    stats.clausesPerRecord.push(clauseKeys.length)
    console.log('  + accepted ' + id + ' [' + clauseKeys.join(', ') + ']')
  }

  // Write to staging ONLY (guarded).
  const outPath = path.join(STAGING_DIR, family + '.staging.json')
  writeStagingOnly(outPath, {
    contract_family: family,
    schema: 'v2',
    source: 'SEC EDGAR public filings',
    generated_note: 'STAGING — reviewed:false, not promoted to index.json',
    record_count: records.length,
    deals: records
  })
  console.log('  wrote ' + records.length + ' record(s) -> ' +
    path.relative(path.join(__dirname, '..'), outPath))
  return { stats, records }
}

// Hard guard: refuse to write anywhere except under precedents/staging/, and never
// to index.json.
function writeStagingOnly(filePath, obj) {
  const resolved = path.resolve(filePath)
  if (resolved === path.resolve(INDEX_PATH))
    throw new Error('refusing to write index.json from the staging ingest')
  if (!resolved.startsWith(path.resolve(STAGING_DIR) + path.sep))
    throw new Error('refusing to write outside precedents/staging/: ' + resolved)
  fs.mkdirSync(path.dirname(resolved), { recursive: true })
  fs.writeFileSync(resolved, JSON.stringify(obj, null, 2) + '\n')
}

function printReport(results) {
  console.log('\n======================= PILOT YIELD REPORT =======================')
  for (const { stats } of results) {
    console.log('\nFamily: ' + stats.family)
    console.log('  candidate exhibits found : ' + stats.candidates)
    console.log('  documents fetched        : ' + stats.fetched)
    console.log('  accepted (usable docs)   : ' + stats.accepted)
    console.log('  rejected by content gate : ' + stats.rejected)
    console.log('  fetch errors / rate-limit: ' + stats.fetchErrors)
    console.log('  parse failures           : ' + stats.parseFailures)
    const usableClauses = Object.entries(stats.clauseCounts).filter(([, n]) => n > 0)
    console.log('  usable clauses by type   : ' +
      (usableClauses.length ? usableClauses.map(([t, n]) => t + '=' + n).join(', ') : '(none)'))
    const totalClauses = Object.values(stats.clauseCounts).reduce((a, b) => a + b, 0)
    console.log('  total clause excerpts    : ' + totalClauses)
    if (Object.keys(stats.rejections).length) {
      console.log('  rejection reasons:')
      for (const [r, n] of Object.entries(stats.rejections)) console.log('    - ' + r + ': ' + n)
    }
  }
  console.log('\n  global rate-limit backoffs: ' + _rateLimitHits)
  console.log('==================================================================')
}

async function main() {
  const argv = process.argv.slice(2)
  const famArg = (argv.includes('--family') ? argv[argv.indexOf('--family') + 1] : null)
  const maxArg = (argv.includes('--max') ? parseInt(argv[argv.indexOf('--max') + 1], 10) : null)

  const plan = famArg
    ? [[famArg, maxArg || 10]]
    : [['commercial_lease', 10], ['nda', 10]]

  console.log('ContractsCompare STAGING ingest (schema v2) — writes to precedents/staging/ only')
  console.log('User-Agent: ' + USER_AGENT + ' | throttle: ~' + (1000 / REQUEST_SPACING_MS) + ' req/s')

  const results = []
  for (const [family, max] of plan) {
    if (!FAMILY_CONFIG[family]) { console.log('  (skipping unknown family: ' + family + ')'); continue }
    results.push(await ingestFamily(family, max))
  }
  printReport(results)
}

main().catch(e => { console.error('FATAL:', e.message); process.exit(1) })
