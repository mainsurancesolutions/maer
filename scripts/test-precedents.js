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

// ── 5. Contract families: taxonomy + detection + validation ─────────────────
console.log('\nContract families:')
check('three contract families defined',
  engine.CONTRACT_FAMILIES.length === 3 &&
  ['ma', 'commercial_lease', 'nda'].every(f => engine.CONTRACT_FAMILIES.includes(f)))
check('lease taxonomy has the expected 8 clause types', engine.TAXONOMIES.commercial_lease.length === 8)
check('nda taxonomy has the expected 9 clause types', engine.TAXONOMIES.nda.length === 9)

const LEASE_RENT = 'Tenant shall pay Base Rent and Minimum Rent; the annual rent shall ' +
  'increase based on the Consumer Price Index each year.'
const LEASE_ASSIGN = 'Tenant shall not assign this Lease or sublease the Premises without ' +
  'Landlord consent. Assignment and subletting are restricted.'
const NDA_DEF = 'Confidential Information means any proprietary information disclosed by a ' +
  'party. Confidential Information shall not include information that is publicly available.'
const NDA_REMEDIES = 'The parties agree monetary damages are inadequate and that injunctive ' +
  'relief and equitable relief are appropriate given the risk of irreparable harm.'
check('lease rent clause detects rent_escalation',
  engine.detectClauseTypes(LEASE_RENT, 'commercial_lease')[0] === 'rent_escalation',
  engine.detectClauseTypes(LEASE_RENT, 'commercial_lease').join(','))
check('lease assignment clause detects assignment_subletting',
  engine.detectClauseTypes(LEASE_ASSIGN, 'commercial_lease')[0] === 'assignment_subletting',
  engine.detectClauseTypes(LEASE_ASSIGN, 'commercial_lease').join(','))
check('nda definition clause detects definition_confidential',
  engine.detectClauseTypes(NDA_DEF, 'nda')[0] === 'definition_confidential',
  engine.detectClauseTypes(NDA_DEF, 'nda').join(','))
check('nda remedies clause detects remedies',
  engine.detectClauseTypes(NDA_REMEDIES, 'nda')[0] === 'remedies',
  engine.detectClauseTypes(NDA_REMEDIES, 'nda').join(','))
check('M&A detection unchanged by default (no family arg)',
  engine.detectClauseTypes(SAMPLES[3][1])[0] === 'mae')

// Family-aware validation: a lease and an NDA staging record validate; a bad clause
// key for the family is rejected; the real M&A index.json still validates.
function staged(id, family, clauseKey){
  return { id, label: id + ' label', contract_family: family,
    source_url: 'https://www.sec.gov/x', source_form: 'EX-10.1',
    filing_date: '2022-01-01', reviewed: false,
    clauses: { [clauseKey]: { excerpt: 'Some operative clause text for testing.', terms: null } } }
}
check('a valid lease record validates',
  engine.validateLibrary({ deals: [staged('lease-1', 'commercial_lease', 'rent_escalation')] }).ok)
check('a valid NDA record validates',
  engine.validateLibrary({ deals: [staged('nda-1', 'nda', 'definition_confidential')] }).ok)
check('a clause key outside the family taxonomy is rejected',
  !engine.validateLibrary({ deals: [staged('lease-bad', 'commercial_lease', 'mae')] }).ok)
check('an unknown contract_family is rejected',
  !engine.validateLibrary({ deals: [staged('x', 'franchise', 'rent_escalation')] }).ok)

// ── 6. M&A indemnity terms extraction ───────────────────────────────────────
console.log('\nIndemnity terms extraction (extractIndemnityTerms):')
const INDEM = 'Subject to the limitations herein, the Sellers shall indemnify the Buyer for ' +
  'Losses. The Sellers shall not be liable until the aggregate Losses exceed a deductible of ' +
  '0.75% of the Purchase Price. The aggregate liability of the Sellers for indemnification ' +
  'shall not exceed 10% of the Purchase Price. The representations shall survive for eighteen ' +
  '(18) months after the Closing. An amount equal to 5% of the Purchase Price shall be held in ' +
  'escrow. Nothing herein shall limit claims arising from fraud.'
const T = engine.extractIndemnityTerms(INDEM)
check('extracts cap_pct_of_price = 10', T.cap_pct_of_price === 10, 'got ' + T.cap_pct_of_price)
check('extracts basket deductible 0.75%',
  T.basket_type === 'deductible' && T.basket_pct_of_price === 0.75,
  T.basket_type + '/' + T.basket_pct_of_price)
check('extracts survival_months = 18', T.survival_months === 18, 'got ' + T.survival_months)
check('extracts escrow_pct_of_price = 5', T.escrow_pct_of_price === 5, 'got ' + T.escrow_pct_of_price)
check('extracts fraud_carveout = true', T.fraud_carveout === true, 'got ' + T.fraud_carveout)
check('quotes a source sentence for each extracted value',
  Object.keys(T.sources).length >= 4 && Object.values(T.sources).every(s => typeof s === 'string' && s.length > 0))
const T0 = engine.extractIndemnityTerms('The Paying Agent will pay the Merger Consideration ' +
  'to holders in exchange for their Certificates.')
check('non-indemnity text yields no terms', engine.hasAnyTerm(T0) === false)

// ── 7. Section-heading-aware extraction & family inference ──────────────────
console.log('\nSection-anchored extraction:')
const LEASE_DOC = [
  '4. Base Rent. Tenant shall pay to Landlord base rent in the amount of $10,000 per ' +
  'month, which shall increase by three percent (3%) on each anniversary of the ' +
  'Commencement Date during the Term of this Lease.',
  '5. Security Deposit. Tenant shall deposit with Landlord a security deposit of $20,000 ' +
  'to secure Tenant\'s faithful performance of the terms, covenants and conditions of this ' +
  'Lease, which deposit shall be returned within thirty days after expiration of the Term.',
  '18. Right of First Refusal. If Landlord receives a bona fide offer to purchase the ' +
  'Premises, Tenant shall have a right of first refusal to purchase the Premises on the ' +
  'same terms, and the fixed rent during any such holdover period shall be as stated in ' +
  'the third-party offer delivered to Tenant.'
].join('\n')

check('classifyHeading maps "Base Rent" -> rent_escalation',
  engine.classifyHeading('Base Rent', 'commercial_lease') === 'rent_escalation')
check('classifyHeading maps "Additional Rent" -> cam_opex (longest match wins)',
  engine.classifyHeading('Additional Rent', 'commercial_lease') === 'cam_opex')
check('classifyHeading returns null for a non-clause heading (ROFR)',
  engine.classifyHeading('Right of First Refusal', 'commercial_lease') === null)

const rentEx = engine.extractClauseBySection(LEASE_DOC, 'commercial_lease', 'rent_escalation')
check('rent excerpt comes from the Base Rent section',
  !!rentEx && /base rent/i.test(rentEx), rentEx)
check('rent excerpt does NOT come from the ROFR/estoppel section',
  !!rentEx && !/right of first refusal/i.test(rentEx), rentEx)
check('security deposit excerpt comes from its own section',
  /security deposit/i.test(engine.extractClauseBySection(LEASE_DOC, 'commercial_lease', 'security_deposit') || ''))

// "fixed rent" appears only inside a ROFR section -> no cross-section fallback.
const ROFR_ONLY = '18. Right of First Refusal. The fixed rent during any such period shall ' +
  'be as stated in the third-party offer delivered to Tenant, and Tenant may elect to ' +
  'purchase the Premises on the same terms within ten business days of such notice.'
check('no rent excerpt when "rent" only appears in a contradicting section',
  engine.extractClauseBySection(ROFR_ONLY, 'commercial_lease', 'rent_escalation') === null)

console.log('\nTable-of-contents skipping:')
check('isLikelyToc flags a TOC fragment',
  engine.isLikelyToc('3.1 Due Organization 19 3.2 Authorization 20 3.3 Non-Contravention 21 3.4 Capitalization 22 3.5 Financials 23'))
check('isLikelyToc does not flag operative prose with a cross-reference',
  !engine.isLikelyToc('The Seller represents and warrants pursuant to Section 3.1 of this Agreement that it has good title.'))
const MA_TOC = [
  'ARTICLE III. REPRESENTATIONS AND WARRANTIES OF SELLER 19 3.1 Due Organization 19 ' +
  '3.2 Authorization 20 3.3 Non-Contravention 21 3.4 Capitalization 22 3.5 Financial Statements 23',
  'ARTICLE III. Representations and Warranties of Seller. The Seller hereby represents and ' +
  'warrants to the Buyer that the statements contained in this Article III are true and correct ' +
  'as of the date hereof, subject to the exceptions set forth in the Disclosure Schedules.'
].join('\n')
const repsEx = engine.extractClauseBySection(MA_TOC, 'ma', 'reps_warranties')
check('reps extraction skips the TOC and returns the operative section',
  !!repsEx && /hereby represents and warrants/i.test(repsEx) && !engine.isLikelyToc(repsEx), repsEx)

console.log('\nContract family inference (for demand logging):')
check('infers commercial_lease',
  engine.inferContractFamily('The Landlord and Tenant agree the Base Rent and common area maintenance charges.') === 'commercial_lease')
check('infers nda',
  engine.inferContractFamily('Confidential Information means any proprietary information; injunctive relief applies.') === 'nda')
check('infers ma',
  engine.inferContractFamily('"Material Adverse Effect" means any change; the parties make representations and warranties.') === 'ma')
check('returns unknown when nothing scores',
  engine.inferContractFamily('The sky is blue and the grass is green today.') === 'unknown')

// ── Summary ─────────────────────────────────────────────────────────────────
console.log('\n' + passed + ' passed, ' + failed + ' failed')
process.exit(failed === 0 ? 0 : 1)
