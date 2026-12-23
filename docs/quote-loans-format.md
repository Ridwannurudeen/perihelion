# Quote-loans data for the paid buyer table

The loan evidence file (`deployments/loan-evidence.json`) carries the paid
buyer results in its top-level `quoteLoans` field. The paid buyer lane changes
its record into this shape before export, so the site parser
(`web/src/lib/loan-evidence.ts`) and the paid buyer verifier describe the same
fields.

## Where it sits

`quoteLoans` is either `null` or an object with exactly `terms` and `loans`.
When `quoteLoans` is not null, the same file must also have
`verifier.quote`, a summary with `run` (a non-empty string), `result: "PASS"`,
`offline: false` and `checks: { passed, total }` where `passed` equals `total`
and `total` is a positive integer. `pending` is not allowed on
`verifier.quote` and only `verifier.demo` may be `PENDING`.

If `quoteLoans` is `null`, `verifier.quote` must be absent. The site hides the
paid buyer table until valid `quoteLoans` data exists, and rejects the whole
loan evidence file if this data fails the checks below.

Amounts are decimal strings with at most 7 decimal places, never JSON numbers.
USDC and GATED amounts are token units.

## `quoteLoans.terms`

`terms` has exactly three fields:

| Field | Type | Meaning |
|---|---|---|
| `reserve` | `{ "amount": string, "unit": "USDC" }` | The USDC buyer reserve locked for each paid loan. `amount` must be above zero. For the paid runs this is `860`. |
| `sharePrice` | decimal string | The mock share price at the start, in USDC per share. Must be above zero. |
| `takeoverPrice` | decimal string | The share price at or below which anyone can start a liquidation and close the loan, and the buyer gets all the shares for the debt. Must be above zero and must not exceed `sharePrice`. |

The price fall is computed by the page from the two prices:

```
priceFallPercent = (1 - takeoverPrice / sharePrice) * 100
```

For the paid runs, with 1,000 shares at 1.00, an 850 USDC loan and the test
pool's 0.90 and 0.95 factors, the threshold is
`850 / (0.90 * 0.95) = 994.15` USDC for 1,000 shares, or `0.99415` per share.
That is a fall of `0.585%` from `1.00`, shown as about `0.6%`. Record the
inputs as:

```json
"terms": {
  "reserve": { "amount": "860", "unit": "USDC" },
  "sharePrice": "1.00",
  "takeoverPrice": "0.99415"
}
```

## `quoteLoans.loans`

`loans` has exactly the four endings `repaid`, `liquidated`, `frozen` and
`clawback`. The paid buyer run maps its four records as Q1 = `repaid`,
Q2 = `liquidated`, Q3 = `frozen`, Q4 = `clawback`. All four must be present.

Each ending has exactly these fields:

| Field | Type | Meaning |
|---|---|---|
| `fee` | `{ "amount": string, "unit": "USDC" }` | The fee paid to the buyer. `amount` must not be negative. |
| `daysQuoted` | non-negative integer | Quoted term in days. |
| `daysHeld` | non-negative integer | Days the buyer's USDC was locked. |
| `net` | object | Net result for each party, keyed by `borrower`, `buyer`, `lenders`, `issuer`, and optionally `stranger`, `bidder` or `cover`. All four required parties must be present. |
| `totals` | object | Sum of the net lines for each unit. Every unit present must sum to exactly `0`. |

Each `net` party entry has exactly:

- `label`: a non-empty string, for example `"Borrower"`, `"Buyer"`,
  `"Lenders"`, `"Issuer"`.
- `amounts`: an object keyed by token unit (`USDC`, `GATED`, `NOTE` as
  present). Every party must list the same unit set, and `USDC` must be one of
  them. Amounts are signed decimal strings: positive means received, negative
  means paid.

`totals` must list exactly the same units as `net` and each value must be
`"0"` after the amounts add up. A missing ending, an unknown field, a negative
fee, a wrong unit, a negative or malformed decimal, or totals that do not add
up are rejected.

## One valid example

This is the `quoteLoans` fragment used by the local paid buyer fixture. It is
local test data, not a public testnet run.

```json
{
  "terms": {
    "reserve": { "amount": "860", "unit": "USDC" },
    "sharePrice": "1.00",
    "takeoverPrice": "0.99415"
  },
  "loans": {
    "repaid": {
      "fee": { "amount": "0.4241096", "unit": "USDC" },
      "daysQuoted": 3,
      "daysHeld": 3,
      "net": {
        "borrower": {
          "label": "Borrower",
          "amounts": { "USDC": "-0.4341096", "GATED": "0" }
        },
        "buyer": {
          "label": "Buyer",
          "amounts": { "USDC": "0.4241096", "GATED": "0" }
        },
        "lenders": {
          "label": "Lenders",
          "amounts": { "USDC": "0.0100000", "GATED": "0" }
        },
        "issuer": {
          "label": "Issuer",
          "amounts": { "USDC": "0", "GATED": "0" }
        }
      },
      "totals": { "USDC": "0", "GATED": "0" }
    },
    "liquidated": {
      "fee": { "amount": "0.1413699", "unit": "USDC" },
      "daysQuoted": 1,
      "daysHeld": 1,
      "net": {
        "borrower": {
          "label": "Borrower",
          "amounts": { "USDC": "-50.14", "GATED": "-1000" }
        },
        "buyer": {
          "label": "Buyer",
          "amounts": { "USDC": "50.12", "GATED": "1000" }
        },
        "lenders": {
          "label": "Lenders",
          "amounts": { "USDC": "0.02", "GATED": "0" }
        },
        "issuer": {
          "label": "Issuer",
          "amounts": { "USDC": "0", "GATED": "0" }
        }
      },
      "totals": { "USDC": "0", "GATED": "0" }
    },
    "frozen": {
      "fee": { "amount": "0.1413699", "unit": "USDC" },
      "daysQuoted": 1,
      "daysHeld": 1,
      "net": {
        "borrower": {
          "label": "Borrower",
          "amounts": { "USDC": "849.74", "GATED": "-1000" }
        },
        "buyer": {
          "label": "Buyer",
          "amounts": { "USDC": "-849.88", "GATED": "1000" }
        },
        "lenders": {
          "label": "Lenders",
          "amounts": { "USDC": "0.14", "GATED": "0" }
        },
        "issuer": {
          "label": "Issuer",
          "amounts": { "USDC": "0", "GATED": "0" }
        }
      },
      "totals": { "USDC": "0", "GATED": "0" }
    },
    "clawback": {
      "fee": { "amount": "0.1413699", "unit": "USDC" },
      "daysQuoted": 1,
      "daysHeld": 1,
      "net": {
        "borrower": {
          "label": "Borrower",
          "amounts": { "USDC": "849.74", "GATED": "-1000" }
        },
        "buyer": {
          "label": "Buyer",
          "amounts": { "USDC": "-849.88", "GATED": "0" }
        },
        "lenders": {
          "label": "Lenders",
          "amounts": { "USDC": "0.14", "GATED": "0" }
        },
        "issuer": {
          "label": "Issuer",
          "amounts": { "USDC": "0", "GATED": "1000" }
        }
      },
      "totals": { "USDC": "0", "GATED": "0" }
    }
  }
}
```

A complete file also carries the rest of the loan evidence fields (`schemaVersion`,
`kind`, `network`, `generatedAt`, `exportedAt`, `sourceRevision`, `contracts`,
`wasmHashes`, `verifier` including the PASS `quote` summary, and the four
`loans` entries). The full local example is
`web/test-fixtures/loan-evidence-paid.json`.

## What the page shows from it

The paid buyer table shows the fee, days quoted and days held for each ending,
the net line for every party, the 860 USDC reserve from `terms.reserve`, and
the price fall sentence computed from `terms.sharePrice` and
`terms.takeoverPrice`: "If the share price falls about 0.6% (to 0.99415 or
lower), anyone can close the loan and the buyer gets all the shares for the
debt."
