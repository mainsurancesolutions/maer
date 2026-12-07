// Unit tests for the precedent library engine (lib/precedents.js) and schema v2.
//
// Pure/offline — no running server required. Run:
//   node scripts/test-precedents.js
// Exits non-zero if any check fails (so it can gate a deploy).

const path = require('path')
const engine = require('../lib/precedents')

let passed = 0, failed = 0
function ok(name){ passed++; console.log('  PASS ' + name) }
function bad(name, detail){ failed++; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')) }
function check(name, cond, detail){ cond ? ok(name) : bad(name, detail) }

// ── 1. Schema validation of the real library ────────────────────────────────
console.log('Schema validation (precedents/index.json):')
const lib = engine.loadLibrary(path.join(__dirname, '..'))
const v = engine.validateLibrary(lib)
check('index.json validates against schema v2', v.ok, v.errors.join('; '))
check('deal_count matches deals.length',
  lib.deal_count === lib.deals.length,
  lib.deal_count + ' vs ' + lib.deals.length)
check('every clause key is in the taxonomy',
  lib.deals.every(d => Object.keys(d.clauses || {}).every(k => engine.TAXONOMY.includes(k))))
check('no excerpt exceeds 1200 chars',
  lib.deals.every(d => Object.values(d.clauses || {}).every(c => (c.excerpt || '').length <= 1200)))

// ── 2. Clause detection on representative clauses ────────────────────────────
console.log('\nClause detection (detectClauseTypes):')
const SAMPLES = [
  ['indemnification',
    'The Seller shall indemnify and hold harmless the Buyer Indemnified Parties ' +
    'from and against any Losses; provided that the Indemnifying Party\'s aggregate ' +
    'liability shall be subject to the Cap.'],
  ['termination_fee',
    'If this Agreement is terminated, the Company shall pay Parent a termination fee ' +
    'of $25,000,000. A reverse termination fee is payable by Parent in certain cases.'],
  ['purchase_price_adjustment',
    'The Purchase Price shall be adjusted based on Closing Net Working Capital ' +
    'relative to the Target. Within 90 days Buyer shall deliver a Closing Statement ' +
    'reflecting the post-closing adjustment (the true-up).'],
  ['mae',
    '"Company Material Adverse Effect" means any change, event or effect that has had ' +
    'a material adverse effect on the business, financial condition or results of ' +
    'operations of the Company, excluding general economic conditions.'],
  ['non_compete',
    'For a period of three years, Seller shall not, directly or indirectly, compete ' +
    'with the Business, and shall abide by the non-competition and non-solicitation ' +
    'covenants set forth herein.']
]
for (const [expected, text] of SAMPLES) {
  const got = engine.detectClauseTypes(text)
  check('detects ' + expected + ' as primary type', got[0] === expected,
    'got [' + got.join(', ') + ']')
}

const UNRELATED =
  'This Agreement may be executed in one or more counterparts, each of which shall ' +
  'be deemed an original, and all of which together shall constitute one and the ' +
  'same instrument. This Agreement shall be governed by the laws of Delaware.'
const unrelated = engine.detectClauseTypes(UNRELATED)
check('unrelated clause returns none (no reps_warranties default)',
  unrelated.length === 0, 'got [' + unrelated.join(', ') + ']')

check('detectClauseTypes returns at most 2 types',
  SAMPLES.concat([[null, UNRELATED]]).every(([, t]) => engine.detectClauseTypes(t).length <= 2))

// ── 3. Selection: <=5 and reviewed-first ordering ───────────────────────────
console.log('\nSelection (selectPrecedents):')
function deal(id, reviewed, year){
  return {
    id, label: id, company: id, buyer: 'B', year, industry: 'Test',
    deal_size_mm: 300, deal_type: 'public_merger', has_rwi: null,
    source_url: 'https://www.sec.gov/x', source_form: '8-K', filing_date: null,
    reviewed, clauses: { mae: { excerpt: 'Material Adverse Effect means anything bad.' } }
  }
}

// 7 matching deals -> capped at 5
const sevenLib = { deals: Array.from({ length: 7 }, (_, i) => deal('d' + i, true, 2020 + i)) }
const capSel = engine.selectPrecedents(sevenLib, ['mae'], {})
check('selection returns at most 5 precedents', capSel.precedents.length === 5,
  'got ' + capSel.precedents.length)
check('selection reports N_total correctly', capSel.nTotal === 7, 'got ' + capSel.nTotal)
check('selection reports N_matched correctly', capSel.nMatched === 7, 'got ' + capSel.nMatched)

// reviewed-first must beat recency: older-reviewed should outrank newer-unreviewed
const orderLib = { deals: [
  deal('new-unreviewed', false, 2024),
  deal('old-reviewed', true, 2018)
]}
const orderSel = engine.selectPrecedents(orderLib, ['mae'], {})
check('reviewed deal is ordered before a newer unreviewed deal',
  orderSel.precedents[0].id === 'old-reviewed',
  'first was ' + (orderSel.precedents[0] && orderSel.precedents[0].id))

// excerpts trimmed to 800 for selection
const longLib = { deals: [ (() => { const d = deal('long', true, 2022);
  d.clauses.mae.excerpt = 'Material Adverse Effect ' + 'x'.repeat(2000); return d })() ] }
const longSel = engine.selectPrecedents(longLib, ['mae'], {})
check('selected excerpt is trimmed to <=800 chars',
  longSel.precedents[0].excerpt.length <= 800, 'got ' + longSel.precedents[0].excerpt.length)

// ── 4. Sample-size truthfulness via buildAnalysisContext ────────────────────
console.log('\nSample-size context (buildAnalysisContext):')
const maeCtx = engine.buildAnalysisContext(lib, SAMPLES[3][1])
check('MAE context cites real precedents', maeCtx.cited.length > 0, 'cited 0')
check('MAE context reports N of M honestly',
  maeCtx.nTotal === lib.deals.length && maeCtx.nMatched > 0 && maeCtx.nMatched <= maeCtx.nTotal,
  maeCtx.nMatched + '/' + maeCtx.nTotal)
check('limited-sample wording present when N_matched < 5',
  maeCtx.nMatched >= 5 || /limited precedents available|LIMITED sample/i.test(maeCtx.promptText))

const noneCtx = engine.buildAnalysisContext(lib, UNRELATED)
check('no-match context cites nothing', noneCtx.cited.length === 0, 'cited ' + noneCtx.cited.length)
check('no-match context tells model there is no comparable clause',
  /no comparable clause|did not match any clause type/i.test(noneCtx.promptText))

// ── Summary ─────────────────────────────────────────────────────────────────
console.log('\n' + passed + ' passed, ' + failed + ' failed')
process.exit(failed === 0 ? 0 : 1)
