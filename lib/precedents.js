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

// Contract families the library can hold. A deal/record with no contract_family
// is treated as 'ma' for backward compatibility with the original M&A seed set.
const CONTRACT_FAMILIES = ['ma', 'commercial_lease', 'nda']
const DEFAULT_FAMILY = 'ma'

// The M&A clause taxonomy. (Exported as TAXONOMY for backward compatibility.)
const MA_TAXONOMY = [
  'mae', 'reps_warranties', 'indemnification', 'survival', 'escrow_holdback',
  'purchase_price_adjustment', 'closing_conditions', 'termination_fee',
  'non_compete', 'covenants_interim', 'rwi_provisions', 'knowledge_definition',
  'fraud_carveout', 'materiality_scrape', 'sandbagging', 'exclusive_remedy'
]
const TAXONOMY = MA_TAXONOMY

// Commercial lease clause taxonomy (office / industrial / retail).
const LEASE_TAXONOMY = [
  'rent_escalation', 'term_renewal', 'assignment_subletting', 'security_deposit',
  'default_remedies', 'indemnity', 'cam_opex', 'termination'
]

// NDA / confidentiality agreement clause taxonomy.
const NDA_TAXONOMY = [
  'definition_confidential', 'exclusions', 'term_survival', 'permitted_disclosures',
  'return_destruction', 'residuals', 'remedies', 'governing_law', 'non_solicit'
]

const TAXONOMIES = {
  ma: MA_TAXONOMY,
  commercial_lease: LEASE_TAXONOMY,
  nda: NDA_TAXONOMY
}

function normalizeFamily(family) {
  return CONTRACT_FAMILIES.includes(family) ? family : DEFAULT_FAMILY
}
function taxonomyFor(family) {
  return TAXONOMIES[normalizeFamily(family)]
}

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
  exclusive_remedy: 'Exclusive Remedy',
  // Commercial lease
  rent_escalation: 'Rent / Escalation',
  term_renewal: 'Term / Renewal',
  assignment_subletting: 'Assignment / Subletting',
  security_deposit: 'Security Deposit',
  default_remedies: 'Default / Remedies',
  indemnity: 'Indemnity',
  cam_opex: 'CAM / Operating Expenses',
  termination: 'Termination',
  // NDA / confidentiality
  definition_confidential: 'Definition of Confidential Information',
  exclusions: 'Exclusions',
  term_survival: 'Term / Survival',
  permitted_disclosures: 'Permitted Disclosures',
  return_destruction: 'Return / Destruction',
  residuals: 'Residuals',
  remedies: 'Remedies',
  governing_law: 'Governing Law',
  non_solicit: 'Non-Solicit'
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
// Alias: the M&A signal set (CLAUSE_SIGNALS stays exported for backward compat).
const MA_SIGNALS = CLAUSE_SIGNALS

// Commercial lease clause signals.
const LEASE_SIGNALS = {
  rent_escalation: [
    ['base rent', 5], ['minimum rent', 5], ['annual rent', 4], ['monthly rent', 4],
    ['rent shall increase', 5], ['annual increase', 4], ['escalation', 5],
    ['consumer price index', 4], ['base year', 4], ['fixed rent', 4]
  ],
  term_renewal: [
    ['term of this lease', 6], ['lease term', 5], ['option to renew', 6],
    ['renewal option', 6], ['extension term', 5], ['commencement date', 4],
    ['expiration date', 3], ['initial term', 4]
  ],
  assignment_subletting: [
    ['assignment and subletting', 7], ['assignment or subletting', 7],
    ['sublease', 5], ['sublet', 5], ['assign this lease', 6],
    ['assignment of this lease', 6]
  ],
  security_deposit: [
    ['security deposit', 7], ['letter of credit', 3]
  ],
  default_remedies: [
    ['event of default', 6], ['events of default', 6], ['default by tenant', 6],
    ['remedies', 4], ['cure period', 4], ['landlord\'s remedies', 6]
  ],
  indemnity: [
    ['indemnify', 5], ['indemnification', 5], ['hold harmless', 5],
    ['defend, indemnify', 6], ['indemnify and hold harmless', 6]
  ],
  cam_opex: [
    ['common area maintenance', 7], ['operating expenses', 6],
    ['proportionate share', 5], ['operating costs', 5], ['cam', 4],
    ['real estate taxes', 4], ['pass-through', 4]
  ],
  termination: [
    ['terminate this lease', 6], ['right to terminate', 5], ['early termination', 6],
    ['termination of this lease', 6], ['surrender of the premises', 4]
  ]
}

// NDA / confidentiality clause signals.
const NDA_SIGNALS = {
  definition_confidential: [
    ['confidential information means', 7], ['"confidential information"', 6],
    ['definition of confidential', 6], ['proprietary information', 4],
    ['means any information', 3]
  ],
  exclusions: [
    ['shall not include', 6], ['does not include', 5], ['will not include', 5],
    ['exceptions to', 4], ['publicly available', 5], ['already in the possession', 5],
    ['rightfully received', 4], ['independently developed', 5]
  ],
  term_survival: [
    ['shall survive', 5], ['survive termination', 6], ['term of this agreement', 5],
    ['for a period of', 5], ['remain in effect', 4], ['perpetuity', 4]
  ],
  permitted_disclosures: [
    ['permitted disclosure', 7], ['required by law', 5], ['compelled disclosure', 6],
    ['pursuant to a subpoena', 6], ['governmental authority', 4],
    ['court order', 4], ['on a need-to-know basis', 5]
  ],
  return_destruction: [
    ['return or destroy', 7], ['return or destruction', 7], ['destroy all', 5],
    ['return all', 5], ['promptly return', 5], ['certify in writing', 4]
  ],
  residuals: [
    ['residuals', 7], ['unaided memory', 7], ['residual knowledge', 7],
    ['retained in the memory', 6]
  ],
  remedies: [
    ['injunctive relief', 7], ['irreparable harm', 7], ['irreparable injury', 7],
    ['equitable relief', 6], ['specific performance', 5], ['without posting', 4]
  ],
  governing_law: [
    ['governed by the laws', 6], ['governing law', 6], ['laws of the state of', 5],
    ['without regard to its conflict', 4], ['exclusive jurisdiction', 4]
  ],
  non_solicit: [
    ['non-solicitation', 7], ['shall not solicit', 7], ['not solicit', 5],
    ['no-hire', 6], ['non-solicit', 7], ['solicit for employment', 6]
  ]
}

const SIGNALS_BY_FAMILY = {
  ma: MA_SIGNALS,
  commercial_lease: LEASE_SIGNALS,
  nda: NDA_SIGNALS
}
function signalsFor(family) {
  return SIGNALS_BY_FAMILY[normalizeFamily(family)]
}

// Score every clause type (within the given family) against the text; return
// {type, score} sorted by score (desc), tie-broken by taxonomy order for
// determinism. Only types that score > 0. Defaults to the M&A family.
function scoreClauseTypes(text, family = DEFAULT_FAMILY) {
  const lower = (text || '').toLowerCase()
  const taxonomy = taxonomyFor(family)
  const signals = signalsFor(family)
  const scores = []
  for (const type of taxonomy) {
    let s = 0
    for (const [phrase, w] of (signals[type] || [])) {
      if (lower.includes(phrase)) s += w
    }
    if (s > 0) scores.push({ type, score: s })
  }
  scores.sort((a, b) =>
    (b.score - a.score) || (taxonomy.indexOf(a.type) - taxonomy.indexOf(b.type)))
  return scores
}

// Up to 2 ranked clause types (within the family). Returns [] when nothing scores
// (NO reps_warranties default — an unrecognized clause yields none).
function detectClauseTypes(text, family = DEFAULT_FAMILY) {
  return scoreClauseTypes(text, family).slice(0, 2).map(x => x.type)
}

// Best family for an unknown clause: the family whose signals score highest.
// Returns 'unknown' when nothing scores in any family. Used for demand logging —
// callers pass clause TEXT but only the family label is ever retained.
function inferContractFamily(text) {
  let best = 'unknown', bestScore = 0
  for (const fam of CONTRACT_FAMILIES) {
    const top = scoreClauseTypes(text, fam)[0]
    if (top && top.score > bestScore) { bestScore = top.score; best = fam }
  }
  return best
}

// ── Section-heading-aware clause location ────────────────────────────────────
// Heading keywords per family/clause type. Heading classification prefers the
// LONGEST matched keyword, so "additional rent" -> cam_opex beats "rent", and
// "security deposit" -> security_deposit beats a bare "deposit".
const HEADINGS = {
  commercial_lease: {
    rent_escalation: ['base rent', 'minimum rent', 'fixed rent', 'annual rent', 'rent adjustment',
      'rent escalation', 'escalation', 'cost of living', 'rental', 'rent'],
    term_renewal: ['term of lease', 'lease term', 'renewal term', 'renewal option', 'option to renew',
      'option to extend', 'extension option', 'renewal', 'extension', 'term'],
    assignment_subletting: ['assignment and subletting', 'assignment or subletting', 'subletting',
      'sublease', 'subletting and assignment', 'assignment'],
    security_deposit: ['security deposit', 'letter of credit', 'deposit'],
    default_remedies: ['events of default', 'event of default', 'default and remedies',
      'landlord remedies', 'remedies', 'default'],
    indemnity: ['indemnification', 'indemnity', 'hold harmless'],
    cam_opex: ['common area maintenance', 'operating expenses', 'operating costs', 'additional rent',
      'real estate taxes', 'taxes and operating expenses', 'cam'],
    termination: ['early termination', 'right to terminate', 'termination', 'surrender']
  },
  nda: {
    definition_confidential: ['definition of confidential information', 'confidential information',
      'proprietary information', 'definitions'],
    exclusions: ['exclusions from confidential information', 'exclusions', 'exceptions',
      'information not confidential', 'limitations'],
    term_survival: ['term and termination', 'survival', 'duration', 'term'],
    permitted_disclosures: ['permitted disclosures', 'required disclosure', 'compelled disclosure',
      'legally required disclosure', 'disclosure required by law'],
    return_destruction: ['return or destruction of materials', 'return of materials',
      'return or destruction', 'return of confidential information'],
    residuals: ['residuals'],
    remedies: ['injunctive relief', 'equitable remedies', 'specific performance', 'remedies'],
    governing_law: ['governing law and jurisdiction', 'governing law', 'applicable law', 'jurisdiction'],
    non_solicit: ['non-solicitation', 'solicitation of employees', 'no-hire', 'non-solicit']
  },
  ma: {
    indemnification: ['limitations on indemnification', 'survival and indemnification',
      'indemnification obligations', 'indemnification', 'indemnity'],
    survival: ['survival of representations', 'survival period', 'survival'],
    escrow_holdback: ['indemnity escrow', 'escrow', 'holdback'],
    purchase_price_adjustment: ['purchase price adjustment', 'working capital adjustment',
      'post-closing adjustment', 'adjustment to purchase price'],
    mae: ['material adverse effect'],
    reps_warranties: ['representations and warranties'],
    closing_conditions: ['conditions to closing', 'conditions to the obligations', 'closing conditions'],
    termination_fee: ['termination fee'],
    non_compete: ['non-competition', 'restrictive covenants', 'non-compete'],
    covenants_interim: ['conduct of business', 'interim operations']
  }
}
function headingsFor(family) { return HEADINGS[normalizeFamily(family)] || {} }

// Classify a heading string to a clause type within a family (longest keyword wins),
// or null when it matches none.
function classifyHeading(heading, family) {
  const hl = (heading || '').toLowerCase()
  const map = headingsFor(family)
  let best = null, bestLen = 0
  for (const type of Object.keys(map)) {
    for (const kw of map[type]) {
      if (hl.includes(kw) && kw.length > bestLen) { best = type; bestLen = kw.length }
    }
  }
  return best
}

// Is this short line a plausible Title-Case / ALL-CAPS heading (e.g. "Base Rent",
// "Assignment and Subletting", "SECURITY DEPOSIT")?
function looksLikeTitleHeading(line) {
  if (line.length < 3 || line.length > 55) return false
  const words = line.split(/\s+/)
  if (words.length > 7) return false
  if (/[.;:]$/.test(line)) return false // sentence-ish, not a heading
  const connectors = new Set(['and', 'or', 'of', 'the', 'to', 'for', 'in', 'a', 'an', '&', 'with'])
  return words.every(w =>
    connectors.has(w.toLowerCase()) || /^[A-Z][A-Za-z'&/()-]*$/.test(w) || /^[A-Z0-9'&/()-]+$/.test(w))
}

// Split document text (newlines preserved at block boundaries) into { heading, body }
// sections. Detects inline-numbered ("12. Assignment..."), ARTICLE/SECTION,
// split-line (number then title on next line), and Title-Case / ALL-CAPS headings.
function splitSections(text) {
  const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean)
  const inlineRes = [
    /^(?:ARTICLE|Article)\s+[IVXLCDM0-9]+[.:]?\s+(\S.*)$/,
    /^(?:SECTION|Section)\s+\d+(?:\.\d+)*[.:]?\s+(\S.*)$/,
    /^\d{1,2}(?:\.\d{1,2})*[.)]\s+([A-Z].*)$/
  ]
  const loneNumberRe = /^(?:ARTICLE\s+[IVXLCDM0-9]+|SECTION\s+\d+(?:\.\d+)*|\d{1,2}(?:\.\d{1,2})*)[.):]?$/i

  function inlineHeading(line) {
    for (const re of inlineRes) { const m = re.exec(line); if (m) return m[1] }
    return null
  }

  const sections = []
  let cur = { heading: '', body: '' }
  let pendingNumber = false
  const pushCur = () => { if (cur.heading || cur.body) sections.push(cur) }

  for (const line of lines) {
    // A lone "4." / "SECTION 5" / "ARTICLE III" — the title is on the next line.
    if (loneNumberRe.test(line)) { pendingNumber = true; continue }

    if (pendingNumber) {
      pendingNumber = false
      if (looksLikeTitleHeading(line)) { pushCur(); cur = { heading: line.replace(/[.:]$/, '').trim(), body: '' }; continue }
      // not a title — treat as ordinary body
    }

    const inl = inlineHeading(line)
    if (inl !== null) {
      pushCur()
      let title = inl, rest = ''
      const sep = inl.search(/[.:](?:\s|$)/)
      if (sep !== -1) { title = inl.slice(0, sep).trim(); rest = inl.slice(sep + 1).trim() }
      if (title.length > 70) { rest = (title.slice(70) + ' ' + rest).trim(); title = title.slice(0, 70) }
      cur = { heading: title, body: rest }
      continue
    }

    if (looksLikeTitleHeading(line)) { pushCur(); cur = { heading: line.trim(), body: '' }; continue }

    cur.body += (cur.body ? ' ' : '') + line
  }
  pushCur()
  return sections
}

// Heuristic: does this text look like a table-of-contents fragment (section numbers
// + page numbers + dotted leaders) rather than operative language? Operative clauses
// reference a section or two; a TOC lists many with trailing page numbers.
function isLikelyToc(text) {
  const t = String(text || '')
  if (!t) return false
  const dotLeaders = (t.match(/\.{4,}|(?:\.\s){4,}/g) || []).length
  const secNums = (t.match(/\b\d+\.\d+\b/g) || []).length      // 3.1, 3.2, ...
  const pageNums = (t.match(/\s\d{1,3}(?=\s|$)/g) || []).length // trailing page numbers
  return dotLeaders >= 2 || secNums >= 6 || (secNums >= 4 && pageNums >= 5)
}

// Locate a clause by SECTION HEADING first, then keyword-score WITHIN the matched
// section to pick the excerpt start. Sections whose heading classifies to a
// different clause type (or to none) are never used, so a ROFR/estoppel section can
// never be returned for rent_escalation. Table-of-contents fragments are skipped.
// Returns an excerpt (<=maxChars) or null.
function extractClauseBySection(text, family, clauseType, opts = {}) {
  const maxChars = opts.maxChars || 1200
  const sections = splitSections(text)
  const sigPhrases = ((signalsFor(family)[clauseType]) || []).map(s => s[0])
  const cands = sections.filter(s =>
    classifyHeading(s.heading, family) === clauseType && (s.body || '').length > 120)
  for (const s of cands) {
    if (isLikelyToc(s.body)) continue // skip TOC entries; keep looking for the real section
    const body = s.body
    let startIdx = 0
    for (const p of sigPhrases) {
      const i = body.toLowerCase().indexOf(p)
      if (i !== -1) { startIdx = Math.max(0, i - 40); break }
    }
    // Snap back to a word boundary so the excerpt never starts mid-word.
    if (startIdx > 0) { const sp = body.lastIndexOf(' ', startIdx); startIdx = sp === -1 ? 0 : sp + 1 }
    let ex = ((s.heading ? s.heading + '. ' : '') + body.substring(startIdx)).replace(/\s+/g, ' ').trim()
    const lastPeriod = ex.lastIndexOf('. ')
    if (lastPeriod > 400) ex = ex.slice(0, lastPeriod + 1)
    if (ex.length < 160) continue
    if (isLikelyToc(ex)) continue // final guard on the chosen excerpt
    return ex.substring(0, maxChars)
  }
  return null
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

  // Open-license templates and embedded (non-standalone) clauses are reference
  // material, never "market" evidence — exclude them from selection entirely.
  let candidates = deals.filter(d => d.clauses && types.some(t => d.clauses[t]) &&
    d.source_type !== 'open_template' && d.source_type !== 'embedded')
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

// Validate a parsed library against schema v2 (family-aware). Returns {ok, errors[]}.
// A deal with no contract_family is treated as M&A ('ma'), so the original seed set
// stays valid. M&A deals keep the full strict field set; lease/NDA records (used in
// staging) require only the common fields and validate clause keys against their
// own family taxonomy.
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

    if ('contract_family' in d && !CONTRACT_FAMILIES.includes(d.contract_family))
      errors.push(tag + ': contract_family invalid (' + d.contract_family + ')')
    const fam = normalizeFamily(d.contract_family)

    // Common required fields (all families)
    for (const f of ['id', 'label', 'source_url']) {
      if (typeof d[f] !== 'string' || !d[f]) errors.push(tag + ': missing/invalid ' + f)
    }
    if (typeof d.id === 'string') {
      if (ids.has(d.id)) errors.push(tag + ': duplicate id')
      ids.add(d.id)
    }
    if (typeof d.reviewed !== 'boolean') errors.push(tag + ': reviewed must be boolean')
    if (!(typeof d.source_form === 'string' || d.source_form === null))
      errors.push(tag + ': source_form must be string|null')
    if (!(typeof d.filing_date === 'string' || d.filing_date === null))
      errors.push(tag + ': filing_date must be string|null')

    if (fam === 'ma') {
      // Full strict M&A field set. (industry is optional metadata — staged
      // private-target deals often don't state it — but must be string|null.)
      if (typeof d.company !== 'string' || !d.company) errors.push(tag + ': missing/invalid company')
      if ('industry' in d && !(typeof d.industry === 'string' || d.industry === null))
        errors.push(tag + ': industry must be string|null')
      if (typeof d.year !== 'number') errors.push(tag + ': year must be a number')
      if (!(typeof d.deal_size_mm === 'number' || d.deal_size_mm === null))
        errors.push(tag + ': deal_size_mm must be number|null')
      if (!DEAL_TYPES.includes(d.deal_type)) errors.push(tag + ': deal_type invalid (' + d.deal_type + ')')
      if (!(d.has_rwi === true || d.has_rwi === false || d.has_rwi === null))
        errors.push(tag + ': has_rwi must be true|false|null')
    } else {
      // Lease / NDA: these fields are optional, but type-checked when present.
      if ('year' in d && !(typeof d.year === 'number' || d.year === null))
        errors.push(tag + ': year must be number|null')
      if ('deal_size_mm' in d && !(typeof d.deal_size_mm === 'number' || d.deal_size_mm === null))
        errors.push(tag + ': deal_size_mm must be number|null')
      if ('deal_type' in d && !(d.deal_type === null || DEAL_TYPES.includes(d.deal_type)))
        errors.push(tag + ': deal_type invalid (' + d.deal_type + ')')
    }

    if (!d.clauses || typeof d.clauses !== 'object') { errors.push(tag + ': clauses missing'); return }
    const taxonomy = taxonomyFor(fam)
    Object.keys(d.clauses).forEach(k => {
      if (!taxonomy.includes(k)) errors.push(tag + ': clause key not in ' + fam + ' taxonomy: ' + k)
      const c = d.clauses[k]
      if (!c || typeof c !== 'object') { errors.push(tag + '.' + k + ': clause must be an object'); return }
      if (typeof c.excerpt !== 'string' || !c.excerpt) errors.push(tag + '.' + k + ': excerpt missing/invalid')
      else if (c.excerpt.length > 1200) errors.push(tag + '.' + k + ': excerpt exceeds 1200 chars (' + c.excerpt.length + ')')
      if ('terms' in c && c.terms !== null && (typeof c.terms !== 'object' || Array.isArray(c.terms)))
        errors.push(tag + '.' + k + ': terms must be an object or null when present')
    })
  })
  return { ok: errors.length === 0, errors }
}

// Split prose into rough sentences for term scanning.
function splitSentences(text) {
  return String(text || '').replace(/\s+/g, ' ')
    .split(/(?<=[.;])\s+(?=[A-Z0-9"$(])/).map(s => s.trim()).filter(Boolean)
}

// Extract structured M&A indemnification terms from a clause excerpt. ONLY records
// a value when the text states it explicitly, and stores the source sentence that
// justified each value under `sources`. Any value not clearly stated stays null —
// nothing is guessed or inferred.
function extractIndemnityTerms(text) {
  const terms = {
    basket_type: null, basket_pct_of_price: null, basket_amount_usd: null,
    cap_pct_of_price: null, cap_amount_usd: null, survival_months: null,
    escrow_pct_of_price: null, escrow_amount_usd: null, fraud_carveout: null,
    sources: {}
  }
  if (!text) return terms
  const moneyOf = (s) => {
    const m = s.match(/\$\s?([\d,]+(?:\.\d+)?)\s*(million|billion|mm|bn)?/i)
    if (!m) return null
    let v = parseFloat(m[1].replace(/,/g, ''))
    const u = (m[2] || '').toLowerCase()
    if (u === 'million' || u === 'mm') v *= 1e6
    else if (u === 'billion' || u === 'bn') v *= 1e9
    return v
  }
  const pctOf = (s) => { const m = s.match(/(\d{1,2}(?:\.\d+)?)\s*%/); return m ? parseFloat(m[1]) : null }
  const monthsOf = (s) => {
    const mm = s.match(/(\d{1,3})\s*\)?\s*months?/i); if (mm) return parseInt(mm[1], 10)
    const yy = s.match(/(\d{1,2})\s*\)?\s*years?/i); if (yy) return parseInt(yy[1], 10) * 12
    return null
  }

  for (const s of splitSentences(text)) {
    const l = s.toLowerCase()

    // Cap — % of price preferred, else a dollar ceiling.
    if (terms.cap_pct_of_price === null && terms.cap_amount_usd === null &&
        /(indemnif|losses|liability)/.test(l) &&
        /(cap\b|shall not exceed|maximum aggregate|aggregate liability|not to exceed|in no event)/.test(l)) {
      if (/purchase price|base purchase price|aggregate consideration|total consideration/.test(l)) {
        const p = pctOf(s)
        if (p !== null) { terms.cap_pct_of_price = p; terms.sources.cap_pct_of_price = s; continue }
      }
      const amt = moneyOf(s)
      if (amt !== null) { terms.cap_amount_usd = amt; terms.sources.cap_amount_usd = s; continue }
    }

    // Basket / deductible / threshold.
    if (terms.basket_pct_of_price === null && terms.basket_amount_usd === null &&
        terms.basket_type === null &&
        /(basket|deductible|threshold|shall not be liable.*until|until.*exceed|only to the extent)/.test(l)) {
      let bt = null
      if (/tipping/.test(l)) bt = 'tipping'
      else if (/first dollar|from the first dollar/.test(l)) bt = 'first_dollar'
      else if (/deductible|only to the extent|in excess of|exceeds? such/.test(l)) bt = 'deductible'
      const p = pctOf(s), amt = moneyOf(s)
      if (p !== null) terms.basket_pct_of_price = p
      if (amt !== null) terms.basket_amount_usd = amt
      if (p !== null || amt !== null || bt) {
        terms.basket_type = bt
        terms.sources.basket = s
      }
    }

    // Survival period.
    if (terms.survival_months === null && /surviv/.test(l)) {
      const mo = monthsOf(l)
      if (mo !== null) { terms.survival_months = mo; terms.sources.survival_months = s }
    }

    // Escrow / holdback / retention.
    if (terms.escrow_pct_of_price === null && terms.escrow_amount_usd === null &&
        /(escrow|holdback|retention amount)/.test(l)) {
      const p = pctOf(s), amt = moneyOf(s)
      if (p !== null && /purchase price|consideration/.test(l)) {
        terms.escrow_pct_of_price = p; terms.sources.escrow_pct_of_price = s
      } else if (amt !== null) {
        terms.escrow_amount_usd = amt; terms.sources.escrow_amount_usd = s
      }
    }

    // Fraud carve-out (e.g. "except in the case of fraud", "nothing shall limit
    // claims arising from fraud", "the Cap shall not apply to fraud").
    if (terms.fraud_carveout === null && /fraud/.test(l) &&
        /(except|carve|shall not apply|other than|excluding|notwithstanding|limit|arising from|case of fraud|claims? (?:for|of|arising) )/.test(l)) {
      terms.fraud_carveout = true; terms.sources.fraud_carveout = s
    }
  }
  return terms
}

// True if an extracted terms object contains at least one non-null value.
function hasAnyTerm(terms) {
  if (!terms) return false
  return ['basket_type', 'basket_pct_of_price', 'basket_amount_usd', 'cap_pct_of_price',
    'cap_amount_usd', 'survival_months', 'escrow_pct_of_price', 'escrow_amount_usd',
    'fraud_carveout'].some(k => terms[k] !== null && terms[k] !== undefined)
}

module.exports = {
  TAXONOMY, TYPE_LABELS, DEAL_TYPES, CLAUSE_SIGNALS,
  CONTRACT_FAMILIES, DEFAULT_FAMILY, TAXONOMIES, LEASE_TAXONOMY, NDA_TAXONOMY,
  SIGNALS_BY_FAMILY, HEADINGS, normalizeFamily, taxonomyFor, signalsFor, headingsFor,
  scoreClauseTypes, detectClauseTypes, inferContractFamily, inferDocType, selectPrecedents,
  buildAnalysisContext, loadLibrary, validateLibrary,
  splitSentences, extractIndemnityTerms, hasAnyTerm,
  splitSections, classifyHeading, extractClauseBySection, isLikelyToc
}
