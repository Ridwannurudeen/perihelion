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
| `fee` | `{ "amount": string, "unit": "USDC" }` | The fee paid to the buyer. `amount` must be 6.00% a year on the reserve for `daysQuoted` days, rounded up to the seventh decimal: `ceil(reserve * 600 * daysQuoted / (10000 * 365))` in the smallest unit of USDC, as `scripts/quote_terms.py` works it out. |
| `daysQuoted` | positive integer | Quoted term in days. The fee sentence uses this value. |
| `daysHeld` | positive integer | Days the buyer's USDC was locked, counting each day started: `max(1, ceil(heldSeconds / 86400))`. |
| `heldSeconds` | non-negative integer | Seconds the buyer's USDC was locked. Q2 would read as a 1-day loan from `daysHeld` although it was open for about a minute. |
| `feePaid` | `{ "at": ISO time, "txHash": 64-hex string }` | The time and transaction in which the loan opened. The fee is paid in full at the draw. The time must not be after `exportedAt`, and the hash must not appear in another loan. |
| `net` | object | Net result for each party, keyed by `borrower`, `buyer`, `lenders`, `issuer`, and optionally `stranger`, `bidder` or `cover`. All four required parties must be present. Cash and shares are separate movements and are never valued in `net`. |
| `valuations` | non-empty array | The net result for each party at one or more named share prices. Each entry has `sharePrice`, `when` and `values`. Q2 has two entries, at `0.90` and `1.00`; the other three have one at `1.00`. Every party in `net` must appear in `values`, and `values[party] = net[party].USDC + net[party].GATED x sharePrice`. The values must sum to zero. |
| `totals` | object | Sum of the net lines for each unit. Every unit present must sum to exactly `0`. |

Each `net` party entry has exactly:

- `label`: a non-empty string, for example `"Borrower"`, `"Buyer"`,
  `"Lenders"`, `"Issuer"`.
- `amounts`: an object keyed by token unit (`USDC`, `GATED`, `NOTE` as
  present). Every party must list the same unit set, and `USDC` must be one of
  them. Amounts are signed decimal strings: positive means received, negative
  means paid.

Each `valuations` entry has exactly:

- `sharePrice`: positive decimal string.
- `when`: non-empty string naming the moment, for example `"mock price when
  the auction began"` or `"after the mock price was put back"`.
- `values`: an object keyed by every party in `net`, with signed decimal
  strings. The parser computes every value from `net` and rejects any mismatch
  or non-zero sum, so a mix of cash and share values cannot hide in the file.

`net` must also be possible for the ending it names:

- `repaid`: the buyer's USDC equals the fee and no shares change hands.
- `liquidated` and `frozen`: the buyer pays USDC and receives every share the
  borrower gave up. On `liquidated` a bidder may receive the shares instead.
- `clawback`: the buyer pays USDC and receives no shares, and the issuer holds
  every share the borrower gave up.
- The buyer never pays more than the reserve less the fee, and the lenders may
  end below zero only on `liquidated`.

`totals` must list exactly the same units as `net` and each value must be
`"0"` after the amounts add up. A missing ending, an unknown field, a fee
that does not follow the terms, a wrong unit, a negative or malformed decimal, a valuation that does not
equal the cash plus shares at its named price, or totals that do not add up
are rejected.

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
      "fee": { "amount": "0.1413699", "unit": "USDC" },
      "daysQuoted": 1,
      "daysHeld": 1,
      "heldSeconds": 83,
      "feePaid": { "at": "2026-12-23T11:40:00Z", "txHash": "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1" },
      "net": {
        "borrower": { "label": "Borrower", "amounts": { "USDC": "-0.1419999", "GATED": "0" } },
        "buyer": { "label": "Buyer", "amounts": { "USDC": "0.1413699", "GATED": "0" } },
        "lenders": { "label": "Lenders", "amounts": { "USDC": "0.0006300", "GATED": "0" } },
        "issuer": { "label": "Issuer", "amounts": { "USDC": "0", "GATED": "0" } }
      },
      "valuations": [
        { "sharePrice": "1.00", "when": "after repayment", "values": { "borrower": "-0.1419999", "buyer": "0.1413699", "lenders": "0.0006300", "issuer": "0" } }
      ],
      "totals": { "USDC": "0", "GATED": "0" }
    },
    "liquidated": {
      "fee": { "amount": "0.1413699", "unit": "USDC" },
      "daysQuoted": 1,
      "daysHeld": 1,
      "heldSeconds": 71,
      "feePaid": { "at": "2026-12-23T11:42:00Z", "txHash": "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2" },
      "net": {
        "borrower": { "label": "Borrower", "amounts": { "USDC": "849.8586301", "GATED": "-1000" } },
        "buyer": { "label": "Buyer", "amounts": { "USDC": "-849.8586503", "GATED": "1000" } },
        "lenders": { "label": "Lenders", "amounts": { "USDC": "0.0000202", "GATED": "0" } },
        "issuer": { "label": "Issuer", "amounts": { "USDC": "0", "GATED": "0" } }
      },
      "valuations": [
        { "sharePrice": "0.90", "when": "mock price when the auction began", "values": { "borrower": "-50.1413699", "buyer": "50.1413497", "lenders": "0.0000202", "issuer": "0" } },
        { "sharePrice": "1.00", "when": "after the mock price was put back", "values": { "borrower": "-150.1413699", "buyer": "150.1413497", "lenders": "0.0000202", "issuer": "0" } }
      ],
      "totals": { "USDC": "0", "GATED": "0" }
    },
    "frozen": {
      "fee": { "amount": "0.1413699", "unit": "USDC" },
      "daysQuoted": 1,
      "daysHeld": 1,
      "heldSeconds": 94,
      "feePaid": { "at": "2026-12-23T11:44:00Z", "txHash": "c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3" },
      "net": {
        "borrower": { "label": "Borrower", "amounts": { "USDC": "849.8586301", "GATED": "-1000" } },
        "buyer": { "label": "Buyer", "amounts": { "USDC": "-849.8592530", "GATED": "1000" } },
        "lenders": { "label": "Lenders", "amounts": { "USDC": "0.0006229", "GATED": "0" } },
        "issuer": { "label": "Issuer", "amounts": { "USDC": "0", "GATED": "0" } }
      },
      "valuations": [
        { "sharePrice": "1.00", "when": "after the unfreeze", "values": { "borrower": "-150.1413699", "buyer": "150.1407470", "lenders": "0.0006229", "issuer": "0" } }
      ],
      "totals": { "USDC": "0", "GATED": "0" }
    },
    "clawback": {
      "fee": { "amount": "0.1413699", "unit": "USDC" },
      "daysQuoted": 1,
      "daysHeld": 1,
      "heldSeconds": 89,
      "feePaid": { "at": "2026-12-23T11:46:00Z", "txHash": "d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4" },
      "net": {
        "borrower": { "label": "Borrower", "amounts": { "USDC": "849.8586301", "GATED": "-1000" } },
        "buyer": { "label": "Buyer", "amounts": { "USDC": "-849.8589334", "GATED": "0" } },
        "lenders": { "label": "Lenders", "amounts": { "USDC": "0.0003033", "GATED": "0" } },
        "issuer": { "label": "Issuer", "amounts": { "USDC": "0", "GATED": "1000" } }
      },
      "valuations": [
        { "sharePrice": "1.00", "when": "at the price when the shares were taken back", "values": { "borrower": "-150.1413699", "buyer": "-849.8589334", "lenders": "0.0003033", "issuer": "1000" } }
      ],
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

The paid buyer has its own tab, "Paid buyer", at `/app?loan=paid`. The table shows cash and shares as separate movements, never a
total that already counts the shares. It rounds to two decimals in the table
and keeps seven decimals in the folded details. The fee sentence uses
`daysQuoted`, and each ending's `feePaid` time and transaction and
`heldSeconds` appear in the details. The page also shows the 860 USDC reserve
from `terms.reserve`, the price fall sentence computed from `terms.sharePrice`
and `terms.takeoverPrice`: "If the share price falls about 0.6% (to 0.99415 or
lower), anyone can start an auction and then close the loan. Unless a bidder
takes them first, the buyer gets all the shares for the debt.", and this
summary from the `valuations`:

> On the liquidated loan, the buyer is ahead by about 50 USDC with shares at
> 0.90 and ahead by about 150 USDC with shares at 1.00. After a take-back, the
> buyer is down by about 850 USDC.
