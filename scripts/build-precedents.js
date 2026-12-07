// ContractsCompare Precedent Library — STAGING ingest (schema v2, family-aware).
//
// Writes ONLY to precedents/staging/. NEVER writes precedents/index.json. Promotion
// to the live library is a separate, human-reviewed step.
//
// Sources: public SEC EDGAR filings only. Every request carries the research
// User-Agent; the run is throttled to <5 requests/second. Clause excerpts are
// located by SECTION HEADING first (engine.extractClauseBySection), so a
// ROFR/estoppel section can never be returned for rent, etc. Terms are never
// guessed — structured fields stay null unless the filing states them explicitly.
//
// Usage:
//   node scripts/build-precedents.js                     # pilot: leases, NDAs, M&A-private
//   node scripts/build-precedents.js --family commercial_lease --max 10
//   node scripts/build-precedents.js --family nda --max 10
//   node scripts/build-precedents.js --family ma_private --max 10
//
const https = require('https')
const fs = require('fs')
const path = require('path')
const engine = require('../lib/precedents')

const USER_AGENT = 'ContractsCompare research kirk@rwpolicy.com'
const STAGING_DIR = path.join(__dirname, '..', 'precedents', 'staging')
const INDEX_PATH = path.join(__dirname, '..', 'precedents', 'index.json')
const DATE_START = '2019-01-01'
const DATE_END = '2026-12-31'
const REQUEST_SPACING_MS = 250 // ~4 req/s, under the 5/s cap
let MAX_CANDIDATES_PER_FAMILY = 60 // overridable with --max-candidates

function markerCount(text, markers) {
  const l = text.toLowerCase()
  return markers.reduce((n, m) => n + (l.includes(m) ? 1 : 0), 0)
}
function firstIndexOfAny(text, phrases) {
  let best = -1
  for (const p of phrases) {
    const i = text.indexOf(p)
    if (i !== -1 && (best === -1 || i < best)) best = i
  }
  return best
}

// ── Family ingest configuration ──────────────────────────────────────────────
const FAMILY_CONFIG = {
  commercial_lease: {
    engineFamily: 'commercial_lease',
    queries: ['"Lease Agreement"', '"Office Lease"', '"Agreement of Lease"', '"Deed of Lease"'],
    forms: '10-K,10-Q,8-K,S-1,S-11',
    exhibitRe: /^EX-10/i,
    labelNoun: 'Commercial lease',
    idPrefix: 'lease',
    gate(flat) {
      const hits = markerCount(flat, ['landlord', 'tenant', 'premises', 'base rent',
        'minimum rent', 'term of this lease', 'demised'])
      if (hits < 3) return { ok: false, reason: 'not a lease (only ' + hits + ' markers)' }
      if (flat.length < 3000) return { ok: false, reason: 'too short (' + flat.length + ' chars)' }
      return { ok: true }
    }
  },
  nda: {
    engineFamily: 'nda',
    queries: ['"Mutual Non-Disclosure Agreement"', '"Non-Disclosure Agreement"',
      '"Confidentiality Agreement"', '"Mutual Confidentiality Agreement"'],
    forms: '10-K,10-Q,8-K,S-1,S-4',
    exhibitRe: /^EX-(10|99|2)/i,
    labelNoun: 'Confidentiality agreement',
    idPrefix: 'nda',
    gate(flat) {
      const l = flat.toLowerCase()
      if (!l.includes('confidential information')) return { ok: false, reason: 'no "confidential information"' }
      const party = ['receiving party', 'disclosing party', 'recipient', 'the parties'].some(p => l.includes(p))
      if (!party) return { ok: false, reason: 'no disclosing/receiving party structure' }
      if (flat.length < 1800) return { ok: false, reason: 'too short (' + flat.length + ' chars)' }
      return { ok: true }
    },
    // Standalone NDA vs a confidentiality section embedded in another agreement.
    classify(flat) {
      const head = flat.slice(0, 3500).toLowerCase()
      const ndaIdx = firstIndexOfAny(head, ['mutual non-disclosure agreement', 'non-disclosure agreement',
        'nondisclosure agreement', 'mutual confidentiality agreement', 'confidentiality agreement'])
      const otherIdx = firstIndexOfAny(head, ['consulting agreement', 'employment agreement',
        'services agreement', 'master services agreement', 'agreement and plan of merger',
        'asset purchase agreement', 'stock purchase agreement', 'equity purchase agreement',
        'separation agreement', 'settlement agreement', 'lease agreement', 'license agreement',
        'credit agreement', 'operating agreement', 'merger agreement', 'purchase and sale agreement',
        'collaboration agreement', 'supply agreement'])
      if (ndaIdx === -1) return { route: 'reject', reason: 'no standalone NDA/confidentiality title' }
      if (otherIdx !== -1 && otherIdx < ndaIdx) return { route: 'embedded', reason: 'confidentiality embedded in another agreement' }
      return { route: 'standalone' }
    }
  },
  ma_private: {
    engineFamily: 'ma',
    queries: ['"Stock Purchase Agreement"', '"Asset Purchase Agreement"', '"Equity Purchase Agreement"',
      '"Membership Interest Purchase Agreement"', '"Purchase and Sale Agreement"'],
    forms: '8-K,10-Q,10-K,S-1',
    // Primary acquisition agreement only (EX-2.1 / EX-2 / EX-10.1) — skips the
    // ancillary exhibits (voting/support/guaranty) that merely reference the SPA.
    exhibitRe: /^EX-(2(\.0?1)?|10\.0?1)$/i,
    labelNoun: 'Private-target acquisition',
    idPrefix: 'maprv',
    gate(flat) {
      const l = flat.toLowerCase()
      // Kill employee stock / benefit plan noise that matches "Stock Purchase Agreement".
      if (/employee stock purchase|\bespp\b|incentive plan|equity incentive|savings plan|401\(k\)|purchase plan|restricted stock/.test(l))
        return { ok: false, reason: 'stock/benefit plan, not an acquisition' }
      if (!/indemnif/.test(l)) return { ok: false, reason: 'no indemnification' }
      if (!/(sellers?|purchaser|buyer)\b/.test(l)) return { ok: false, reason: 'no buyer/seller parties' }
      if (!/(purchase agreement|purchase and sale|plan of merger)/.test(l)) return { ok: false, reason: 'not an acquisition agreement' }
      // Post-closing indemnity + escrow/survival ⇒ private target (public mergers lack these).
      if (!/(escrow|holdback|survival of|shall survive)/.test(l)) return { ok: false, reason: 'no escrow/survival (likely public merger)' }
      if (/tender offer|offer to purchase|schedule to-t/.test(l)) return { ok: false, reason: 'tender offer (public target)' }
      if (flat.length < 8000) return { ok: false, reason: 'too short (' + flat.length + ' chars)' }
      return { ok: true }
    }
  }
}

// ── HTTP (polite, throttled, retrying) ───────────────────────────────────────
function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }
function rawFetch(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': USER_AGENT, 'Accept': '*/*', 'Accept-Encoding': 'identity' }, timeout: 30000 },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location)
          return rawFetch(res.headers.location).then(resolve).catch(reject)
        if (res.statusCode !== 200) { res.resume(); return resolve({ __status: res.statusCode }) }
        let data = ''
        res.on('data', c => data += c)
        res.on('end', () => { try { resolve(JSON.parse(data)) } catch (e) { resolve(data) } })
      }).on('error', reject).on('timeout', function () { this.destroy(); reject(new Error('timeout')) })
  })
}
let _lastReq = 0, _rateLimitHits = 0
async function fetchUrl(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const wait = Math.max(0, _lastReq + REQUEST_SPACING_MS - Date.now())
    if (wait) await sleep(wait)
    _lastReq = Date.now()
    let r
    try { r = await rawFetch(url) }
    catch (e) { if (attempt < 2) { await sleep(1000); continue } return { __error: e.message } }
    if (r && (r.__status === 503 || r.__status === 429)) { _rateLimitHits++; await sleep(1500 * (attempt + 1)); continue }
    return r
  }
  return { __status: 503 }
}

// ── HTML -> text (newlines preserved at block boundaries for section splitting) ─
function decodeEntities(t) {
  return t
    .replace(/&#8220;|&#147;|&ldquo;/g, '"').replace(/&#8221;|&#148;|&rdquo;/g, '"')
    .replace(/&#8216;|&lsquo;/g, "'").replace(/&#8217;|&rsquo;/g, "'")
    .replace(/&#160;|&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, d) => String.fromCharCode(parseInt(d, 10)))
    .replace(/&[a-z]+;/g, ' ')
}
function htmlToStructured(html) {
  let s = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\s*(br|\/p|\/div|\/tr|\/h[1-6]|\/li)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  s = decodeEntities(s)
  return s.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n')
}
const flatten = (s) => s.replace(/\n/g, ' ').replace(/\s+/g, ' ').trim()

// ── EDGAR full-text search ───────────────────────────────────────────────────
async function searchCandidates(cfg) {
  const seen = new Set(), candidates = []
  // Page each query deeply enough to reach the candidate cap (EFTS returns 10/page).
  const maxFrom = Math.min(290, Math.ceil(MAX_CANDIDATES_PER_FAMILY / cfg.queries.length / 10) * 10 + 90)
  for (const q of cfg.queries) {
    for (let from = 0; from <= maxFrom; from += 10) {
      if (candidates.length >= MAX_CANDIDATES_PER_FAMILY) break
      const url = 'https://efts.sec.gov/LATEST/search-index?q=' + encodeURIComponent(q) +
        '&forms=' + encodeURIComponent(cfg.forms) +
        '&dateRange=custom&startdt=' + DATE_START + '&enddt=' + DATE_END + '&from=' + from
      const r = await fetchUrl(url)
      const hits = (r && r.hits && r.hits.hits) || []
      if (!hits.length) break
      for (const h of hits) {
        const src = h._source || {}
        if (!cfg.exhibitRe.test(src.file_type || '')) continue
        if (seen.has(h._id)) continue
        seen.add(h._id)
        const adsh = h._id.split(':')[0] || ''
        const fn = h._id.split(':')[1] || ''
        const cikNum = parseInt((src.ciks && src.ciks[0]) || '', 10)
        if (!cikNum || !fn) continue
        candidates.push({
          id: h._id,
          url: 'https://www.sec.gov/Archives/edgar/data/' + cikNum + '/' + adsh.replace(/-/g, '') + '/' + fn,
          fileType: src.file_type || '', fileDate: src.file_date || null,
          filer: ((src.display_names || [])[0] || '').replace(/\s*\(CIK[^)]*\)\s*$/i, '').trim(),
          cik: cikNum
        })
        if (candidates.length >= MAX_CANDIDATES_PER_FAMILY) break
      }
    }
  }
  return candidates
}

function slug(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 22) }

// Extract M&A acquisition metadata (deal_type + purchase price if explicitly stated).
function maPrivateMeta(flat) {
  const l = flat.slice(0, 5000).toLowerCase()
  const deal_type = /asset purchase agreement|purchased assets|assumed liabilities/.test(l)
    ? 'private_target_apa' : 'private_target_spa'
  let size_mm = null, priceSource = null
  const m = flat.match(/(?:purchase price|aggregate consideration|base purchase price|total consideration|aggregate purchase price)[^.]{0,90}?\$\s?([\d,]+(?:\.\d+)?)\s*(billion|million)?/i)
  if (m) {
    let v = parseFloat(m[1].replace(/,/g, ''))
    const u = (m[2] || '').toLowerCase()
    if (u === 'billion') v *= 1000
    else if (u === 'million') { /* already MM */ }
    else v = v / 1e6
    size_mm = Math.round(v)
    priceSource = m[0].trim()
  }
  return { deal_type, size_mm, priceSource }
}

// ── Ingest one family ────────────────────────────────────────────────────────
async function ingestFamily(familyKey, maxRecords) {
  const cfg = FAMILY_CONFIG[familyKey]
  const ef = cfg.engineFamily
  const taxonomy = engine.taxonomyFor(ef)
  const stats = {
    family: familyKey, candidates: 0, fetched: 0, accepted: 0, embedded: 0, rejected: 0,
    rejections: {}, fetchErrors: 0, parseFailures: 0, sizeFiltered: 0,
    clauseCounts: Object.fromEntries(taxonomy.map(t => [t, 0])), withTerms: 0, termsDetail: []
  }
  const records = [], embeddedRecords = [], idSeen = new Set()

  console.log('\n=== Ingesting: ' + familyKey + ' (target up to ' + maxRecords + ') ===')
  const candidates = await searchCandidates(cfg)
  stats.candidates = candidates.length
  console.log('  candidate exhibits found: ' + candidates.length)

  for (const c of candidates) {
    if (records.length >= maxRecords) break
    stats.fetched++
    const doc = await fetchUrl(c.url)
    if (doc && (doc.__error || doc.__status)) { stats.fetchErrors++; continue }
    if (typeof doc !== 'string' || doc.length < 1000) { stats.parseFailures++; continue }

    const structured = htmlToStructured(doc)
    const flat = flatten(structured)
    if (flat.length < 800) { stats.parseFailures++; continue }

    const gate = cfg.gate(flat)
    if (!gate.ok) { stats.rejected++; stats.rejections[gate.reason] = (stats.rejections[gate.reason] || 0) + 1; continue }

    // NDA standalone vs embedded routing.
    let route = 'standalone', sourceType = 'SEC EDGAR'
    if (cfg.classify) {
      const cl = cfg.classify(flat)
      if (cl.route === 'reject') { stats.rejected++; stats.rejections[cl.reason] = (stats.rejections[cl.reason] || 0) + 1; continue }
      route = cl.route
      if (route === 'embedded') sourceType = 'embedded'
    }

    // Heading-aware clause extraction.
    const clauses = {}
    for (const clauseType of taxonomy) {
      const ex = engine.extractClauseBySection(structured, ef, clauseType, { maxChars: 1200 })
      if (!ex) continue
      clauses[clauseType] = { excerpt: ex, terms: null }
      stats.clauseCounts[clauseType]++
    }
    if (!Object.keys(clauses).length) {
      stats.rejected++; stats.rejections['no clauses extracted (section-anchored)'] = (stats.rejections['no clauses extracted (section-anchored)'] || 0) + 1; continue
    }

    const year = c.fileDate ? parseInt(c.fileDate.slice(0, 4), 10) : null
    let deal_type = null, size_mm = null, priceSource = null
    if (familyKey === 'ma_private') {
      const meta = maPrivateMeta(flat)
      deal_type = meta.deal_type; size_mm = meta.size_mm; priceSource = meta.priceSource
      // $50M-$1B target range: skip only when a size is stated AND out of range.
      if (size_mm != null && (size_mm < 50 || size_mm > 1000)) {
        stats.sizeFiltered++; stats.rejections['size out of $50M-$1B ($' + size_mm + 'M)'] = (stats.rejections['size out of $50M-$1B ($' + size_mm + 'M)'] || 0) + 1; continue
      }
      // Indemnity terms: scan ALL indemnification/survival/escrow sections (cap/basket
      // numbers often sit in a separate "Limitations on Indemnification" subsection).
      if (clauses.indemnification) {
        const termsText = engine.splitSections(structured)
          .filter(s => ['indemnification', 'survival', 'escrow_holdback'].includes(engine.classifyHeading(s.heading, 'ma')))
          .map(s => s.body).join(' ').slice(0, 9000)
        const terms = engine.extractIndemnityTerms(termsText || clauses.indemnification.excerpt)
        if (engine.hasAnyTerm(terms)) {
          clauses.indemnification.terms = terms
          stats.withTerms++
          stats.termsDetail.push({ filer: c.filer, basket: terms.basket_type, basket_pct: terms.basket_pct_of_price,
            cap_pct: terms.cap_pct_of_price, cap_amt: terms.cap_amount_usd, survival: terms.survival_months, fraud: terms.fraud_carveout })
        }
      }
    }

    let id = cfg.idPrefix + '-' + slug(c.filer || c.cik) + '-' + (year || 'x')
    let base = id, n = 2
    while (idSeen.has(id)) { id = base + '-' + n; n++ }
    idSeen.add(id)

    const labelExtra = familyKey === 'ma_private'
      ? ' (' + (deal_type === 'private_target_apa' ? 'APA' : 'SPA') + ')' : ''
    const rec = {
      id, label: cfg.labelNoun + labelExtra + (year ? ', ' + year : '') + (c.filer ? ' (' + c.filer + ')' : ''),
      contract_family: ef, company: c.filer || null, buyer: null, year, industry: null,
      deal_size_mm: size_mm, deal_type, has_rwi: null,
      source_url: c.url, source_form: c.fileType || null, filing_date: c.fileDate,
      source_type: sourceType, license: 'SEC EDGAR public filing (public record)',
      reviewed: false, clauses
    }
    if (priceSource) rec.price_source = priceSource

    if (route === 'embedded') { embeddedRecords.push(rec); stats.embedded++ }
    else { records.push(rec); stats.accepted++ }
    console.log('  ' + (route === 'embedded' ? '~ embedded ' : '+ accepted ') + id + ' [' + Object.keys(clauses).join(', ') + ']')
  }

  // Write staging (guarded). NDA embedded goes to its own file, excluded from nda.staging.json.
  const outName = (familyKey === 'ma_private') ? 'ma_private' : familyKey
  writeStagingOnly(path.join(STAGING_DIR, outName + '.staging.json'), {
    contract_family: ef, pilot: familyKey, schema: 'v2', source: 'SEC EDGAR public filings',
    generated_note: 'STAGING — reviewed:false, not promoted to index.json',
    record_count: records.length, deals: records
  })
  if (embeddedRecords.length) {
    writeStagingOnly(path.join(STAGING_DIR, 'nda_embedded.staging.json'), {
      contract_family: ef, pilot: 'nda_embedded', schema: 'v2', source: 'SEC EDGAR public filings',
      generated_note: 'STAGING — confidentiality sections embedded in other agreements; source_type=embedded; NOT market precedents',
      record_count: embeddedRecords.length, deals: embeddedRecords
    })
  }
  console.log('  wrote ' + records.length + ' record(s)' + (embeddedRecords.length ? ' (+' + embeddedRecords.length + ' embedded)' : ''))
  return { stats }
}

// ── Open-license NDA templates (item 3) ──────────────────────────────────────
// Only templates whose license PERMITS reuse are listed here. Both verified as
// CC BY 4.0 (reuse/adaptation allowed with attribution): Common Paper and Bonterms.
// Staged with source_type 'open_template' so selectPrecedents never treats them as
// market precedents.
const OPEN_TEMPLATES = [
  {
    id: 'tmpl-commonpaper-mutual-nda', provider: 'Common Paper',
    name: 'Common Paper Standard Mutual NDA',
    license: 'CC BY 4.0', license_url: 'https://creativecommons.org/licenses/by/4.0/',
    source_url: 'https://commonpaper.com/standards/mutual-nda/',
    raw_url: 'https://raw.githubusercontent.com/CommonPaper/Mutual-NDA/main/Mutual-NDA.md',
    attribution: 'Common Paper Standard Mutual NDA, © Common Paper, licensed CC BY 4.0'
  },
  {
    id: 'tmpl-bonterms-mutual-nda', provider: 'Bonterms',
    name: 'Bonterms Mutual NDA (v1.0)',
    license: 'CC BY 4.0', license_url: 'https://creativecommons.org/licenses/by/4.0/',
    source_url: 'https://bonterms.com/forms/bonterms-mutual-nda-v1',
    raw_url: 'https://raw.githubusercontent.com/Bonterms/Mutual-NDA/main/Mutual-NDA.md',
    attribution: 'Bonterms Mutual NDA v1.0, © Bonterms, licensed CC BY 4.0'
  }
]

function mdToStructured(md) {
  return String(md).split(/\r?\n/)
    .map(l => l.replace(/<[^>]+>/g, '')                 // inline HTML (e.g. <span>)
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')          // markdown links -> text
      .replace(/^#{1,6}\s*/, '').replace(/\*\*/g, '').replace(/`/g, '')
      .replace(/^\s*[-*]\s+/, '').replace(/\s+/g, ' ').trim())
    .filter(Boolean).join('\n')
}

async function ingestTemplates() {
  const taxonomy = engine.taxonomyFor('nda')
  const stats = { family: 'nda_open_templates', candidates: OPEN_TEMPLATES.length, fetched: 0,
    accepted: 0, rejected: 0, rejections: {}, fetchErrors: 0, parseFailures: 0,
    clauseCounts: Object.fromEntries(taxonomy.map(t => [t, 0])) }
  const records = []
  console.log('\n=== Ingesting: nda_open_templates (license-verified CC BY 4.0) ===')
  for (const tpl of OPEN_TEMPLATES) {
    stats.fetched++
    const raw = await fetchUrl(tpl.raw_url)
    if (typeof raw !== 'string' || raw.length < 500) { stats.fetchErrors++; console.log('  ! could not fetch ' + tpl.id); continue }
    const structured = mdToStructured(raw)
    const clauses = {}
    for (const clauseType of taxonomy) {
      const ex = engine.extractClauseBySection(structured, 'nda', clauseType, { maxChars: 1200 })
      if (!ex) continue
      clauses[clauseType] = { excerpt: ex, terms: null }
      stats.clauseCounts[clauseType]++
    }
    if (!Object.keys(clauses).length) { stats.rejected++; stats.rejections['no clauses extracted'] = (stats.rejections['no clauses extracted'] || 0) + 1; continue }
    records.push({
      id: tpl.id, label: tpl.name, contract_family: 'nda', company: tpl.provider, buyer: null,
      year: null, industry: null, deal_size_mm: null, deal_type: null, has_rwi: null,
      source_url: tpl.source_url, source_form: null, filing_date: null,
      source_type: 'open_template', license: tpl.license, license_url: tpl.license_url,
      license_verified: true, attribution: tpl.attribution,
      reviewed: false, clauses
    })
    stats.accepted++
    console.log('  + staged ' + tpl.id + ' [' + Object.keys(clauses).join(', ') + '] (' + tpl.license + ')')
  }
  writeStagingOnly(path.join(STAGING_DIR, 'nda_open_templates.staging.json'), {
    contract_family: 'nda', pilot: 'nda_open_templates', schema: 'v2', source: 'open-license templates',
    generated_note: 'STAGING — source_type=open_template (CC BY 4.0, license-verified); REFERENCE ONLY, never market precedents',
    record_count: records.length, deals: records
  })
  console.log('  wrote ' + records.length + ' template record(s)')
  return { stats }
}

function writeStagingOnly(filePath, obj) {
  const resolved = path.resolve(filePath)
  if (resolved === path.resolve(INDEX_PATH)) throw new Error('refusing to write index.json')
  if (!resolved.startsWith(path.resolve(STAGING_DIR) + path.sep)) throw new Error('refusing to write outside precedents/staging/: ' + resolved)
  fs.mkdirSync(path.dirname(resolved), { recursive: true })
  fs.writeFileSync(resolved, JSON.stringify(obj, null, 2) + '\n')
}

function printReport(results) {
  console.log('\n======================= PILOT YIELD REPORT =======================')
  for (const { stats } of results) {
    console.log('\nPilot: ' + stats.family)
    console.log('  candidate exhibits found : ' + stats.candidates)
    console.log('  documents fetched        : ' + stats.fetched)
    console.log('  accepted (usable)        : ' + stats.accepted)
    if (stats.embedded) console.log('  embedded (own file)      : ' + stats.embedded)
    console.log('  rejected by gate/anchor  : ' + stats.rejected)
    if (stats.sizeFiltered) console.log('  skipped (size out of range): ' + stats.sizeFiltered)
    console.log('  fetch errors / rate-limit: ' + stats.fetchErrors)
    console.log('  parse failures           : ' + stats.parseFailures)
    const usable = Object.entries(stats.clauseCounts).filter(([, n]) => n > 0)
    console.log('  usable clauses by type   : ' + (usable.length ? usable.map(([t, n]) => t + '=' + n).join(', ') : '(none)'))
    if (stats.family === 'ma_private') {
      console.log('  records with real indemnity terms (basket/cap/survival/escrow/fraud): ' + stats.withTerms + '/' + stats.accepted)
      stats.termsDetail.forEach(t => console.log('     - ' + (t.filer || '?') + ': ' +
        ['basket=' + t.basket, 'basket_pct=' + t.basket_pct, 'cap_pct=' + t.cap_pct, 'cap_amt=' + t.cap_amt, 'survival_mo=' + t.survival, 'fraud=' + t.fraud]
          .filter(x => !/=null$|=undefined$/.test(x)).join(', ')))
    }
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
  const famArg = argv.includes('--family') ? argv[argv.indexOf('--family') + 1] : null
  const maxArg = argv.includes('--max') ? parseInt(argv[argv.indexOf('--max') + 1], 10) : null
  const templatesOnly = argv.includes('--templates')
  if (argv.includes('--max-candidates')) {
    const mc = parseInt(argv[argv.indexOf('--max-candidates') + 1], 10)
    if (mc > 0) MAX_CANDIDATES_PER_FAMILY = mc
  }
  const plan = famArg ? [[famArg, maxArg || 10]]
    : [['commercial_lease', 10], ['nda', 10], ['ma_private', 10]]

  console.log('ContractsCompare STAGING ingest (schema v2) — writes precedents/staging/ only')
  console.log('User-Agent: ' + USER_AGENT + ' | throttle: ~' + (1000 / REQUEST_SPACING_MS) + ' req/s | section-anchored')

  const results = []
  if (!templatesOnly) {
    for (const [family, max] of plan) {
      if (!FAMILY_CONFIG[family]) { console.log('  (skipping unknown family: ' + family + ')'); continue }
      results.push(await ingestFamily(family, max))
    }
  }
  // Open-license NDA templates run as part of the default pilot (and --templates).
  if (!famArg || templatesOnly) results.push(await ingestTemplates())
  printReport(results)
}

main().catch(e => { console.error('FATAL:', e.message); process.exit(1) })
