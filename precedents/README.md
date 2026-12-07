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

`terms` is optional and free-form per clause type. Examples:
`indemnification: { cap_pct_of_price, basket_type, basket_pct, survival_months }`,
`escrow_holdback: { pct_of_price }`. Only record a term when it is actually in the
agreement — never infer or estimate.

## Clause taxonomy

Clause keys MUST be one of:

```
mae                         reps_warranties           indemnification
survival                    escrow_holdback           purchase_price_adjustment
closing_conditions          termination_fee           non_compete
covenants_interim           rwi_provisions            knowledge_definition
fraud_carveout              materiality_scrape        sandbagging
exclusive_remedy
```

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

## Validate / test

```
node scripts/test-precedents.js
```

Validates `index.json` against this schema, checks clause detection on sample
clauses, and checks selection limits and reviewed-first ordering.
