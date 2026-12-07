// Promote reviewed staging records into precedents/index.json.
//
// Labeling rules (from the review CSV's reviewer_verdict column):
//   OK                         -> promote that clause, record reviewed:true
//   WRONG SECTION / WRONG NUMBER (or any "WRONG…") -> exclude that clause
//   blank / unrecognized       -> held (not promoted)
//   non-sampled staged records -> promoted ONLY with --approve-batch,
//                                 as reviewed:false, source_type "auto_extracted"
//   source_type open_template / embedded -> NEVER promoted (reference only)
//
// Safe by default: DRY-RUN unless --write is passed. On --write it backs up
// index.json first and refuses to write unless the result validates.
//
// Usage:
//   node scripts/promote-precedents.js                 # dry-run (reviewed:true only)
//   node scripts/promote-precedents.js --approve-batch # dry-run incl. non-sampled batch
//   node scripts/promote-precedents.js --write [--approve-batch]
//   node scripts/promote-precedents.js --csv <path> ...
const fs = require('fs')
const path = require('path')
const engine = require('../lib/precedents')

const ROOT = path.join(__dirname, '..')
const INDEX_PATH = path.join(ROOT, 'precedents', 'index.json')
const STAGING_DIR = path.join(ROOT, 'precedents', 'staging')
const BACKUP_DIR = path.join(ROOT, 'precedents', 'backups')

const argv = process.argv.slice(2)
const DO_WRITE = argv.includes('--write')
const APPROVE_BATCH = argv.includes('--approve-batch')
const CSV_PATH = argv.includes('--csv')
  ? argv[argv.indexOf('--csv') + 1]
  : path.join(ROOT, 'precedents', 'review', 'review-sample.csv')
const NEVER_PROMOTE = new Set(['open_template', 'embedded'])

// ── CSV parsing (quoted fields, embedded commas/quotes/newlines, BOM, # comments)
function parseCsv(text) {
  text = text.replace(/^﻿/, '')
  const rows = []
  let row = [], field = '', inQ = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++ } else inQ = false }
      else field += c
    } else {
      if (c === '"') inQ = true
      else if (c === ',') { row.push(field); field = '' }
      else if (c === '\n') { row.push(field); rows.push(row); row = []; field = '' }
      else if (c === '\r') { /* ignore */ }
      else field += c
    }
  }
  if (field.length || row.length) { row.push(field); rows.push(row) }
  return rows.filter(r => r.length && !(r.length === 1 && r[0].trim() === ''))
}

function normVerdict(v) {
  const s = String(v || '').trim().toUpperCase().replace(/\s+/g, ' ')
  if (!s) return 'blank'
  if (['OK', 'GOOD', 'APPROVE', 'APPROVED', 'YES', 'Y'].includes(s)) return 'ok'
  if (s.includes('WRONG') || ['BAD', 'NO', 'EXCLUDE', 'REJECT'].includes(s)) return 'exclude'
  return 'unknown'
}

// Map of record_id -> Map(clause_type -> verdict) from the review CSV.
function loadVerdicts(csvPath) {
  if (!fs.existsSync(csvPath)) throw new Error('review CSV not found: ' + csvPath)
  const rows = parseCsv(fs.readFileSync(csvPath, 'utf8'))
  let headerIdx = rows.findIndex(r => r[0] === 'record_id')
  if (headerIdx === -1) throw new Error('could not find header row (record_id) in CSV')
  const header = rows[headerIdx]
  const col = (name) => header.indexOf(name)
  const iId = col('record_id'), iClause = col('clause_type'), iVerdict = col('reviewer_verdict')
  if (iId < 0 || iClause < 0 || iVerdict < 0) throw new Error('CSV missing required columns')
  const byRecord = new Map()
  const tally = { ok: 0, exclude: 0, blank: 0, unknown: 0, rows: 0 }
  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r]
    if (!row[iId]) continue
    tally.rows++
    const verdict = normVerdict(row[iVerdict])
    tally[verdict]++
    if (!byRecord.has(row[iId])) byRecord.set(row[iId], new Map())
    byRecord.get(row[iId]).set(row[iClause], verdict)
  }
  return { byRecord, tally }
}

function loadStaging() {
  const recs = []
  for (const f of fs.readdirSync(STAGING_DIR).filter(x => x.endsWith('.staging.json'))) {
    const lib = JSON.parse(fs.readFileSync(path.join(STAGING_DIR, f), 'utf8'))
    for (const d of (lib.deals || [])) recs.push(d)
  }
  return recs
}

function famOf(r) { return r.contract_family || 'ma' }
function bump(obj, key) { obj[key] = (obj[key] || 0) + 1 }

function main() {
  const index = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8'))
  const { byRecord, tally } = loadVerdicts(CSV_PATH)
  const staging = loadStaging()

  const existingIds = new Set(index.deals.map(d => d.id))
  const promoted = []
  const stat = {
    excludedByType: { open_template: 0, embedded: 0 },
    reviewedRecords: 0, reviewedClauses: 0, reviewedByFamily: {},
    excludedClauses: 0, heldClauses: 0, unknownClauses: 0,
    sampledHeldRecords: 0,
    batchEligibleRecords: 0, batchEligibleByFamily: {}, batchPromotedRecords: 0, batchClauses: 0,
    idCollisions: []
  }

  for (const rec of staging) {
    const st = rec.source_type
    if (NEVER_PROMOTE.has(st)) { bump(stat.excludedByType, st); continue }
    const fam = famOf(rec)
    const verdicts = byRecord.get(rec.id)

    if (verdicts) {
      // Sampled record: keep only OK clauses.
      const okClauses = {}
      for (const clauseType of Object.keys(rec.clauses)) {
        const v = verdicts.get(clauseType) || 'blank'
        if (v === 'ok') okClauses[clauseType] = rec.clauses[clauseType]
        else if (v === 'exclude') stat.excludedClauses++
        else if (v === 'unknown') stat.unknownClauses++
        else stat.heldClauses++
      }
      if (Object.keys(okClauses).length) {
        promoted.push(Object.assign({}, rec, { clauses: okClauses, reviewed: true }))
        stat.reviewedRecords++
        stat.reviewedClauses += Object.keys(okClauses).length
        bump(stat.reviewedByFamily, fam)
      } else {
        stat.sampledHeldRecords++
      }
    } else {
      // Non-sampled record: batch candidate.
      stat.batchEligibleRecords++
      bump(stat.batchEligibleByFamily, fam)
      if (APPROVE_BATCH) {
        promoted.push(Object.assign({}, rec, { reviewed: false, source_type: 'auto_extracted' }))
        stat.batchPromotedRecords++
        stat.batchClauses += Object.keys(rec.clauses).length
      }
    }
  }

  // Collisions against existing ids (and among promoted).
  const seen = new Set(existingIds)
  for (const p of promoted) { if (seen.has(p.id)) stat.idCollisions.push(p.id); seen.add(p.id) }

  // Safety assertion: no never-promote source types slipped through.
  const leaked = promoted.filter(p => NEVER_PROMOTE.has(p.source_type))

  const newDeals = index.deals.concat(promoted)
  const newLib = Object.assign({}, index, {
    last_updated: new Date().toISOString().slice(0, 10),
    deal_count: newDeals.length,
    deals: newDeals
  })
  const validation = engine.validateLibrary(newLib)

  // ── Dry-run summary ────────────────────────────────────────────────────────
  const famLine = (o) => Object.keys(o).length ? Object.entries(o).map(([k, v]) => k + '=' + v).join(', ') : '(none)'
  console.log('\n================= PROMOTION ' + (DO_WRITE ? '(WRITE)' : 'DRY-RUN') + ' =================')
  console.log('CSV: ' + path.relative(ROOT, CSV_PATH))
  console.log('\nReview CSV verdicts: rows=' + tally.rows + ' | OK=' + tally.ok +
    ' | WRONG/exclude=' + tally.exclude + ' | blank=' + tally.blank + ' | unrecognized=' + tally.unknown)
  console.log('\nReviewed:true promotions (OK clauses):')
  console.log('  records: ' + stat.reviewedRecords + ' | clauses: ' + stat.reviewedClauses +
    ' | by family: ' + famLine(stat.reviewedByFamily))
  console.log('  sampled records held (no OK clause): ' + stat.sampledHeldRecords)
  console.log('  clauses excluded (WRONG): ' + stat.excludedClauses +
    ' | held (blank): ' + stat.heldClauses + ' | unrecognized verdicts: ' + stat.unknownClauses)
  console.log('\nNon-sampled batch (reviewed:false, source_type=auto_extracted):')
  console.log('  eligible records: ' + stat.batchEligibleRecords + ' | by family: ' + famLine(stat.batchEligibleByFamily))
  console.log('  ' + (APPROVE_BATCH
    ? 'INCLUDED (--approve-batch): ' + stat.batchPromotedRecords + ' records, ' + stat.batchClauses + ' clauses'
    : 'NOT included (pass --approve-batch to include)'))
  console.log('\nNever promoted (reference only): open_template=' + stat.excludedByType.open_template +
    ', embedded=' + stat.excludedByType.embedded)
  console.log('\nindex.json deal_count: ' + index.deals.length + ' -> ' + newDeals.length +
    ' (+' + promoted.length + ')')
  console.log('Validation of resulting library: ' + (validation.ok ? 'PASS' : 'FAIL'))
  if (!validation.ok) validation.errors.slice(0, 8).forEach(e => console.log('   - ' + e))
  if (stat.idCollisions.length) console.log('ID COLLISIONS (would abort write): ' + stat.idCollisions.join(', '))
  if (leaked.length) console.log('SAFETY VIOLATION — never-promote types in output: ' + leaked.map(p => p.id).join(', '))

  if (!DO_WRITE) {
    console.log('\nDRY-RUN only — no files written. Re-run with --write to apply.')
    return
  }

  // ── Write path ─────────────────────────────────────────────────────────────
  if (!validation.ok) { console.error('\nABORT: resulting library is invalid; not writing.'); process.exit(1) }
  if (stat.idCollisions.length) { console.error('\nABORT: id collisions; not writing.'); process.exit(1) }
  if (leaked.length) { console.error('\nABORT: never-promote source types present; not writing.'); process.exit(1) }
  if (promoted.length === 0) { console.error('\nABORT: nothing to promote (no OK verdicts / batch not approved).'); process.exit(1) }

  fs.mkdirSync(BACKUP_DIR, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = path.join(BACKUP_DIR, 'index.' + stamp + '.json')
  fs.copyFileSync(INDEX_PATH, backup)
  console.log('\nBacked up index.json -> ' + path.relative(ROOT, backup))
  fs.writeFileSync(INDEX_PATH, JSON.stringify(newLib, null, 2) + '\n')
  console.log('Wrote index.json with ' + newDeals.length + ' deals.')
}

main()
