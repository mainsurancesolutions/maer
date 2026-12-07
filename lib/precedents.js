// ─────────────────────────────────────────────────────────────────────────────
// Precedent library engine (schema v2)
//
// One shared implementation used by the server (/api/analyze-clause,
// /api/search-precedents) and by scripts/test-precedents.js. Keeping detection,
// selection, sample-size accounting, and schema validation here (not inline in
// server.js) is what makes the library testable and lets it scale past the
// current hand-curated seed set.
//
// NOTHING here calls an AI model — clause detection is pure keyword/phrase
// scoring so it is deterministic, free, and unit-testable.
// ─────────────────────────────────────────────────────────────────────────────
const fs = require('fs')
const path = require('path')

// The standard clause taxonomy. Clause keys in index.json MUST be one of these.
const TAXONOMY = [
  'mae', 'reps_warranties', 'indemnification', 'survival', 'escrow_holdback',
  'purchase_price_adjustment', 'closing_conditions', 'termination_fee',
  'non_compete', 'covenants_interim', 'rwi_provisions', 'knowledge_definition',
  'fraud_carveout', 'materiality_scrape', 'sandbagging', 'exclusive_remedy'
]

// Human-readable labels for prompts and the sample-size facts.
const TYPE_LABELS = {
  mae: 'Material Adverse Effect (MAE)',
  reps_warranties: 'Representations & Warranties',
  indemnification: 'Indemnification',
  survival: 'Survival',
  escrow_holdback: 'Escrow / Holdback',
  purchase_price_adjustment: 'Purchase Price Adjustment',
  closing_conditions: 'Closing Conditions',
  termination_fee: 'Termination Fee',
  non_compete: 'Non-Compete / Non-Solicit',
  covenants_interim: 'Interim Operating Covenants',
  rwi_provisions: 'R&W Insurance Provisions',
  knowledge_definition: 'Knowledge Definition',
  fraud_carveout: 'Fraud Carve-Out',
  materiality_scrape: 'Materiality Scrape',
  sandbagging: 'Sandbagging',
  exclusive_remedy: 'Exclusive Remedy'
}

const DEAL_TYPES = ['public_merger', 'private_target_spa', 'private_target_apa']

// Keyword/phrase signals per clause type. Each entry is [lowercase phrase, weight].
// Phrases are deliberately specific (multi-word where possible) so a clause scores
// its own type far above incidental mentions of other types.
const CLAUSE_SIGNALS = {
  mae: [
    ['material adverse effect', 5], ['material adverse change', 5],
    ['company material adverse', 5], ['materially adverse', 2]
  ],
  reps_warranties: [
    ['representations and warranties of the company', 6],
    ['represents and warrants', 4], ['representations and warranties of', 3],
    ['article iii representations', 4], ['section 3 representations', 4],
    ['representation and warranty', 2]
  ],
  indemnification: [
    ['indemnif', 5], ['hold harmless', 4], ['indemnified party', 4],
    ['indemnifying party', 4], ['indemnitee', 3], ['indemnitor', 3]
  ],
  survival: [
    ['survival of representations', 6], ['shall survive the closing', 6],
    ['survival period', 5], ['survive the closing', 5], ['shall survive', 3]
  ],
  escrow_holdback: [
    ['indemnity escrow', 6], ['escrow account', 4], ['escrow amount', 4],
    ['holdback', 5], ['escrow agent', 3], ['escrow', 5]
  ],
  purchase_price_adjustment: [
    ['net working capital', 6], ['purchase price adjustment', 6],
    ['post-closing adjustment', 6], ['working capital', 4],
    ['closing statement', 3], ['estimated closing', 3], ['true-up', 4]
  ],
  closing_conditions: [
    ['conditions to the obligations', 6], ['conditions to closing', 6],
    ['conditions precedent', 6], ['conditions to the merger', 5],
    ['conditions to each party', 5],
    ['obligations of each party to consummate', 5], ['mutual conditions', 4]
  ],
  termination_fee: [
    ['termination fee', 6], ['break-up fee', 6], ['breakup fee', 6],
    ['reverse termination fee', 6], ['company termination fee', 6]
  ],
  non_compete: [
    ['non-competition', 6], ['non-compete', 6], ['noncompete', 6],
    ['shall not compete', 6], ['non-solicitation', 5], ['non-solicit', 5],
    ['nonsolicitation', 5], ['restrictive covenant', 5]
  ],
  covenants_interim: [
    ['conduct of the business', 5], ['conduct of business', 5],
    ['interim operating', 5], ['operating covenants', 4],
    ['pending the closing', 4], ['ordinary course of business', 3],
    ['interim period', 3]
  ],
  rwi_provisions: [
    ['representations and warranties insurance', 7],
    ['representation and warranty insurance', 7], ['r&w insurance', 7],
    ['rwi policy', 7], ['rw insurance policy', 6]
  ],
  knowledge_definition: [
    ['defined as the actual knowledge', 6], ['knowledge means', 6],
    ['knowledge of the company', 5], ['to the knowledge of', 5],
    ['actual knowledge', 4], ['constructive knowledge', 4],
    ['after reasonable inquiry', 4]
  ],
  fraud_carveout: [
    ['except in the case of fraud', 7], ['other than in the case of fraud', 7],
    ['fraud carve', 7], ['in the case of fraud', 6], ['actual fraud', 5],
    ['claims of fraud', 4]
  ],
  materiality_scrape: [
    ['materiality scrape', 7], ['disregarding any materiality', 7],
    ['without giving effect to any materiality', 7],
    ['read without regard to materiality', 7],
    ['qualification shall be disregarded', 6]
  ],
  sandbagging: [
    ['anti-sandbagging', 7], ['sandbagging', 7],
    ['shall not be affected by any knowledge', 7],
    ['shall not be affected by any investigation', 6],
    ['regardless of any knowledge', 6]
  ],
  exclusive_remedy: [
    ['sole and exclusive remedy', 7], ['shall be the sole and exclusive', 6],
    ['exclusive remedy', 5]
  ]
}

// Score every clause type against the text; return {type, score} sorted by score
// (desc), tie-broken by taxonomy order for determinism. Only types that score > 0.
function scoreClauseTypes(text) {
  const lower = (text || '').toLowerCase()
  const scores = []
  for (const type of TAXONOMY) {
    let s = 0
    for (const [phrase, w] of (CLAUSE_SIGNALS[type] || [])) {
      if (lower.includes(phrase)) s += w
    }
    if (s > 0) scores.push({ type, score: s })
  }
  scores.sort((a, b) =>
    (b.score - a.score) || (TAXONOMY.indexOf(a.type) - TAXONOMY.indexOf(b.type)))
  return scores
}

// Up to 2 ranked clause types. Returns [] when nothing scores (NO reps_warranties
// default — an unrecognized clause yields none).
function detectClauseTypes(text) {
  return scoreClauseTypes(text).slice(0, 2).map(x => x.type)
}

// Best-effort guess at the document type from clause text, used only to bias
// selection toward matching deal types. Returns null when unclear.
function inferDocType(text) {
  const l = (text || '').toLowerCase()
  if (/asset purchase agreement|purchased assets|assumed liabilities|bill of sale/.test(l))
    return 'private_target_apa'
  if (/stock purchase agreement|membership interest purchase|purchased shares|sellers? hereby sell/.test(l))
    return 'private_target_spa'
  if (/merger sub|surviving corporation|effective time|merger consideration|constituent corporations|plan of merger/.test(l))
    return 'public_merger'
  return null
}

// Select up to `limit` precedents for the detected types. Ordering preference:
// (a) reviewed deals first, (b) deal_type matching docType where known,
// (c) closer deal size (only when a targetSizeMm is supplied), then (d) recency.
// Reports N_matched / N_total for the PRIMARY detected type for honest citation.
function selectPrecedents(library, detectedTypes, opts = {}) {
  const { docType = null, targetSizeMm = null, excerptChars = 800, limit = 5 } = opts
  const deals = (library && library.deals) || []
  const types = (detectedTypes || []).filter(t => TAXONOMY.includes(t))
  const primary = types[0] || null

  let candidates = deals.filter(d => d.clauses && types.some(t => d.clauses[t]))
  candidates = candidates.slice().sort((a, b) => {
    const rev = (b.reviewed === true ? 1 : 0) - (a.reviewed === true ? 1 : 0)
    if (rev) return rev
    if (docType) {
      const dm = (b.deal_type === docType ? 1 : 0) - (a.deal_type === docType ? 1 : 0)
      if (dm) return dm
    }
    if (targetSizeMm != null &&
        typeof a.deal_size_mm === 'number' && typeof b.deal_size_mm === 'number') {
      const sc = Math.abs(a.deal_size_mm - targetSizeMm) - Math.abs(b.deal_size_mm - targetSizeMm)
      if (sc) return sc
    }
    return (b.year || 0) - (a.year || 0)
  })

  const chosen = candidates.slice(0, limit).map(d => {
    const ct = types.find(t => d.clauses[t]) || null
    const clauseObj = ct ? d.clauses[ct] : null
    const excerpt = clauseObj ? String(clauseObj.excerpt || '').slice(0, excerptChars) : ''
    return {
      id: d.id, label: d.label, company: d.company, buyer: d.buyer,
      year: d.year, industry: d.industry, deal_size_mm: d.deal_size_mm,
      deal_type: d.deal_type, reviewed: d.reviewed === true,
      source_url: d.source_url, clause_type: ct, excerpt
    }
  })

  const nTotal = deals.length
  const nMatched = primary
    ? deals.filter(d => d.clauses && d.clauses[primary]).length
    : 0

  return {
    detectedTypes: types, primary, precedents: chosen,
    nMatched, nTotal, shown: chosen.length, limited: chosen.length < 2
  }
}

// Build everything the analyze-clause endpoint needs in one call:
//   promptText   — the PRECEDENT LIBRARY FACTS + excerpts block to inject
//   cited        — [{label, year, source_url, clause_type}] for the UI line
//   libraryCount — total deals in the library (for "Library: N deals")
function buildAnalysisContext(library, clauseText, opts = {}) {
  const detected = detectClauseTypes(clauseText)
  const docType = inferDocType(clauseText)
  const sel = selectPrecedents(library, detected,
    Object.assign({ docType, excerptChars: 800, limit: 5 }, opts))
  const primaryLabel = sel.primary ? (TYPE_LABELS[sel.primary] || sel.primary) : null

  const lines = ['PRECEDENT LIBRARY FACTS:']
  if (!sel.primary) {
    lines.push('- The clause did not match any clause type in the library taxonomy.')
    lines.push('- The library has no comparable clause to cite. Provide only general ' +
      'commentary, explicitly labeled as general; do not cite any specific deal or ' +
      'assert what is "market" or "typical".')
  } else {
    lines.push('- Detected clause type: ' + primaryLabel + '.')
    lines.push('- The library contains ' + sel.nMatched + ' of ' + sel.nTotal +
      ' deals with this clause type; ' + sel.shown + ' shown below.')
    if (sel.shown === 0) {
      lines.push('- No matching excerpt is available. Provide only general commentary, ' +
        'explicitly labeled as general; do not cite any specific deal.')
    } else if (sel.nMatched < 5) {
      lines.push('- This is a LIMITED sample (fewer than 5 deals). Do NOT call anything ' +
        '"market", "standard", or "typical"; use "in the limited precedents available".')
    }
  }

  let promptText = lines.join('\n')
  if (sel.shown > 0) {
    const block = ['', 'PRECEDENTS (real negotiated transactions from public SEC filings):']
    sel.precedents.forEach((p, i) => {
      block.push('[' + (i + 1) + '] ' + p.label + ' — ' + p.industry + ', ' +
        p.deal_type + ', $' + p.deal_size_mm + 'M, ' + p.year +
        ' (' + (TYPE_LABELS[p.clause_type] || p.clause_type) + '):')
      block.push('"' + p.excerpt + '"')
    })
    promptText += '\n' + block.join('\n')
  }

  const cited = sel.precedents.map(p => ({
    label: p.label, year: p.year, source_url: p.source_url, clause_type: p.clause_type
  }))

  return {
    promptText, cited, libraryCount: sel.nTotal,
    primary: sel.primary, primaryLabel, detectedTypes: sel.detectedTypes,
    nMatched: sel.nMatched, nTotal: sel.nTotal, shown: sel.shown
  }
}

function loadLibrary(baseDir) {
  const p = path.join(baseDir || process.cwd(), 'precedents', 'index.json')
  return JSON.parse(fs.readFileSync(p, 'utf8'))
}

// Validate a parsed library against schema v2. Returns {ok, errors[]}.
function validateLibrary(lib) {
  const errors = []
  if (!lib || typeof lib !== 'object') { errors.push('library is not an object'); return { ok: false, errors } }
  if (!Array.isArray(lib.deals)) { errors.push('deals is not an array'); return { ok: false, errors } }
  if (typeof lib.deal_count === 'number' && lib.deal_count !== lib.deals.length)
    errors.push('deal_count (' + lib.deal_count + ') != deals.length (' + lib.deals.length + ')')

  const ids = new Set()
  lib.deals.forEach((d, i) => {
    const tag = 'deal[' + i + ']' + (d && d.id ? ' ' + d.id : '')
    if (!d || typeof d !== 'object') { errors.push(tag + ': not an object'); return }
    for (const f of ['id', 'label', 'company', 'industry', 'source_url']) {
      if (typeof d[f] !== 'string' || !d[f]) errors.push(tag + ': missing/invalid ' + f)
    }
    if (typeof d.id === 'string') {
      if (ids.has(d.id)) errors.push(tag + ': duplicate id')
      ids.add(d.id)
    }
    if (typeof d.year !== 'number') errors.push(tag + ': year must be a number')
    if (!(typeof d.deal_size_mm === 'number' || d.deal_size_mm === null))
      errors.push(tag + ': deal_size_mm must be number|null')
    if (!DEAL_TYPES.includes(d.deal_type)) errors.push(tag + ': deal_type invalid (' + d.deal_type + ')')
    if (!(d.has_rwi === true || d.has_rwi === false || d.has_rwi === null))
      errors.push(tag + ': has_rwi must be true|false|null')
    if (!(typeof d.source_form === 'string' || d.source_form === null))
      errors.push(tag + ': source_form must be string|null')
    if (!(typeof d.filing_date === 'string' || d.filing_date === null))
      errors.push(tag + ': filing_date must be string|null')
    if (typeof d.reviewed !== 'boolean') errors.push(tag + ': reviewed must be boolean')
    if (!d.clauses || typeof d.clauses !== 'object') { errors.push(tag + ': clauses missing'); return }
    Object.keys(d.clauses).forEach(k => {
      if (!TAXONOMY.includes(k)) errors.push(tag + ': clause key not in taxonomy: ' + k)
      const c = d.clauses[k]
      if (!c || typeof c !== 'object') { errors.push(tag + '.' + k + ': clause must be an object'); return }
      if (typeof c.excerpt !== 'string' || !c.excerpt) errors.push(tag + '.' + k + ': excerpt missing/invalid')
      else if (c.excerpt.length > 1200) errors.push(tag + '.' + k + ': excerpt exceeds 1200 chars (' + c.excerpt.length + ')')
      if ('terms' in c && (typeof c.terms !== 'object' || c.terms === null || Array.isArray(c.terms)))
        errors.push(tag + '.' + k + ': terms must be an object when present')
    })
  })
  return { ok: errors.length === 0, errors }
}

module.exports = {
  TAXONOMY, TYPE_LABELS, DEAL_TYPES, CLAUSE_SIGNALS,
  scoreClauseTypes, detectClauseTypes, inferDocType, selectPrecedents,
  buildAnalysisContext, loadLibrary, validateLibrary
}
