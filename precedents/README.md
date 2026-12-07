# ContractsCompare Precedent Library

Clauses extracted from **public SEC EDGAR filings**, used to ground AI
suggestions in real negotiated outcomes. The library is read by the shared engine
`lib/precedents.js` (clause detection, selection, sample-size accounting, schema
validation), which both the server and `scripts/test-precedents.js` use.

## Source rule (important)

**Only public filings may be added** — agreements filed on SEC EDGAR (or another
public regulator/registry). **Never** add client agreements, confidential drafts,
or any document that is not already public. Every deal must carry a working
`source_url` pointing at the public filing.

## Schema v2

`index.json`:

```
{
  "version": "2.0",
  "schema": "v2",
  "source": "SEC EDGAR public filings",
  "last_updated": "YYYY-MM-DD",
  "deal_count": <int>,            // must equal deals.length
  "deals": [ <deal>, ... ]
}
```

Each **deal**:

| field          | type                          | notes |
|----------------|-------------------------------|-------|
| `id`           | string (unique)               | stable slug, e.g. `checkmate-2022` |
| `contract_family` | enum (optional)            | `ma` \| `commercial_lease` \| `nda`; **absent = `ma`** (keeps the seed set valid) |
| `label`        | string                        | neutral display label, e.g. `"Biopharma acquisition, 2022, ~$250M"` |
| `company`      | string                        | target company |
| `buyer`        | string \| null                | acquirer |
| `year`         | number                        | deal/announcement year |
| `industry`     | string                        | sector |
| `deal_size_mm` | number \| null                | deal size in $MM |
| `deal_type`    | enum                          | `public_merger` \| `private_target_spa` \| `private_target_apa` |
| `has_rwi`      | true \| false \| null         | rep & warranty insurance present (null = unknown) |
| `source_url`   | string                        | link to the public filing |
| `source_form`  | string \| null                | SEC form, e.g. `8-K` |
| `filing_date`  | string \| null                | ISO date of the filing (null = unverified) |
| `reviewed`     | boolean                       | true once a human has verified the excerpts |
| `clauses`      | object                        | keyed by the taxonomy below |

Optional extra metadata (`cik`, `entity_name`) may be carried but is not required.

Each **clause** value is an object:

```
"indemnification": {
  "excerpt": "...",            // required, trimmed to 1,200 chars max
  "terms": {                   // optional — structured facts only where KNOWN
    "cap_pct_of_price": 10,
    "basket_type": "deductible",
    "basket_pct": 0.5,
    "survival_months": 18
  }
}
```

`terms` is optional (object or `null`) and free-form per clause type. Only record a
term when it is actually in the agreement — never infer or estimate.

For **M&A indemnification**, `extractIndemnityTerms()` populates `terms` where the
filing states the value explicitly, and records the justifying sentence under
`terms.sources`:

```
"indemnification": {
  "excerpt": "...",
  "terms": {
    "basket_type": "deductible",     // deductible | first_dollar | tipping | null
    "basket_pct_of_price": 0.75,     // or basket_amount_usd
    "cap_pct_of_price": 10,          // or cap_amount_usd
    "survival_months": 18,
    "escrow_pct_of_price": 5,        // or escrow_amount_usd
    "fraud_carveout": true,
    "sources": { "cap_pct_of_price": "...the source sentence...", ... }
  }
}
```

Any value not clearly stated stays `null`.

## Clause taxonomy (by contract family)

Clause keys MUST belong to the taxonomy of the record's `contract_family`.

**M&A (`ma`)**
```
mae                         reps_warranties           indemnification
survival                    escrow_holdback           purchase_price_adjustment
closing_conditions          termination_fee           non_compete
covenants_interim           rwi_provisions            knowledge_definition
fraud_carveout              materiality_scrape        sandbagging
exclusive_remedy
```

**Commercial lease (`commercial_lease`)**
```
rent_escalation             term_renewal              assignment_subletting
security_deposit            default_remedies          indemnity
cam_opex                    termination
```

**NDA / confidentiality (`nda`)**
```
definition_confidential     exclusions                term_survival
permitted_disclosures       return_destruction        residuals
remedies                    governing_law             non_solicit
```

For lease/NDA records the M&A-only fields (`deal_type`, `has_rwi`, `deal_size_mm`,
`year`, `company`, `industry`) are optional and may be `null`.

## How it is used

- **Detection** (`detectClauseTypes`): keyword/phrase scoring returns up to 2
  ranked clause types. No AI call. Returns none when nothing scores (it does NOT
  default to `reps_warranties`).
- **Selection** (`selectPrecedents`): for the detected types, up to 5 precedents,
  preferring (a) reviewed deals, (b) deal_type matching the user's document type,
  (c) closer deal size, then (d) recency. Excerpts capped at 800 chars for prompts.
- **Honesty**: the server tells the model `N of M` deals contain the clause type
  and how many are shown. When fewer than 5 match, the model must say "in the
  limited precedents available" rather than "market"/"typical". When none match,
  it must say so and label any commentary as general.

## Staging & ingest

New precedents are ingested into **`precedents/staging/`** — never straight into
`index.json`. Promotion from staging to the live library is a separate,
human-reviewed step (set `reviewed: true` only after a person verifies the
excerpts).

```
node scripts/build-precedents.js            # pilot: up to 10 leases + 10 NDAs -> staging
node scripts/build-precedents.js --family commercial_lease --max 10
node scripts/build-precedents.js --family nda --max 5
```

`build-precedents.js` writes schema v2 and is **hard-guarded to write only under
`precedents/staging/`**. It uses EDGAR full-text search with the research
User-Agent, throttles to <5 requests/second, and applies a content gate per family
so mere mentions (investor decks, press releases) are rejected. Staged records
carry `reviewed: false`, `source_url`, `filing_date`, `source_form`, and
`source_type` / `license` (`SEC EDGAR public filing`).

## Validate / test

```
node scripts/test-precedents.js
```

Validates `index.json` against this schema, checks clause detection across all
families, selection limits / reviewed-first ordering, and M&A indemnity-terms
extraction.
