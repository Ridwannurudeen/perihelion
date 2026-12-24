# Quote-loans data for the paid buyer table

The [loan evidence file](loan-evidence.md) carries the paid
buyer results in its top-level `quoteLoans` field. `scripts/export_quote_loans.py`
writes this shape from a finished run after comparing every transaction with
the network. `export-evidence --quote <run>` in `keeper/` takes it into the
file unchanged, and the site parser (`web/src/lib/loan-evidence.ts`) checks it
again. The parser accepts the full export only, not the `--basic` one.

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
| `reserve` | `{ "amount": string, "unit": "USDC" }` | The USDC buyer reserve locked for each paid loan. `amount` must be 860. |
| `sharePrice` | decimal string | The mock share price at the start, in USDC per share. Always `"1.00"`, written exactly so. |
| `takeoverPrice` | decimal string | The share price at or below which anyone can start a liquidation and close the loan, and the buyer gets all the shares for the debt. Must be the price worked out below. |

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
`liquidated` is only the key. Nobody bid on Q2: the loan was closed from
the buyer's cash while its liquidation auction was open. The parser holds the
file to that: the buyer must pay the whole debt and get every share. The page calls it
"Closed during an auction".

Each ending has exactly these fields:

| Field | Type | Meaning |
|---|---|---|
| `fee` | `{ "amount": string, "unit": "USDC" }` | The fee paid to the buyer. `amount` must be 6.00% a year on the reserve for `daysQuoted` days, rounded up to the seventh decimal: `ceil(reserve * 600 * daysQuoted / (10000 * 365))` in the smallest unit of USDC. |
| `daysQuoted` | positive integer | Quoted term in days. The fee sentence uses this value. |
| `daysHeld` | positive integer | Days the loan was open, counting each day started: `max(1, ceil(heldSeconds / 86400))`. |
| `heldSeconds` | non-negative integer | Seconds the loan was open, from the draw to the close. On `repaid` and `liquidated` it must be less than `daysQuoted` days. Q2 would read as a 1-day loan from `daysHeld` although it was open for about a minute. |
| `lockedSeconds` | non-negative integer | Seconds the buyer's cash was locked, from the quote to the first release. Never smaller than `heldSeconds`, and never so long that the first release would come after `exportedAt`. |
| `feePaid` | `{ "at": ISO time, "txHash": 64-hex string }` | The time and transaction in which the loan opened. The fee is paid in full at the draw. The time must not be after `exportedAt`. |
| `closed` | `{ "at": ISO time, "txHash": 64-hex string, "by": string }` | The transaction that closed the loan. `at` is exactly `heldSeconds` after `feePaid.at` and not after `exportedAt`. `by` is `borrower`, `stranger` (the run's own account that is no party to the loan) or `outsider` (an account that is not in the run). It is always `borrower` on `repaid` and never on the others. |
| `net` | object | Net result for each party, keyed by exactly `borrower`, `buyer`, `lenders` and `issuer`. Cash and shares are separate movements and are never valued in `net`. |
| `valuations` | array | The net result for each party at one or two named share prices. Each entry has `sharePrice`, `when`, `priceTx` and `values`. `liquidated` has exactly two entries, `0.90` then `1.00`; the other three have exactly one at `1.00`. Every party in `net` must appear in `values`, and `values[party] = net[party].USDC + net[party].GATED x sharePrice`. The values must sum to zero. |
| `failedAttempts` | array | Earlier tries at the same loan, in order. Always present, often empty. Their amounts are not part of `net`. |
| `untilUnfreeze` | `{ "USDC": string, "frozenShares": string }` | On `frozen` only, and required there: what the buyer was out until the issuer lifted the freeze. `USDC` equals the buyer's net USDC, because the last release pays shares only, and `frozenShares` equals the shares it received then. |
| `totals` | object | Sum of the net lines for each unit. Every unit present must sum to exactly `0`. |

Each `net` party entry has exactly:

- `label`: a non-empty string, for example `"Borrower"`, `"Buyer"`,
  `"Lenders"`, `"Issuer"`.
- `amounts`: an object with exactly `USDC` and `GATED`. Amounts are signed decimal strings: positive means received, negative
  means paid.

Each `valuations` entry has exactly:

- `sharePrice`: `"0.90"` or `"1.00"`, written exactly so.
- `when`: the fixed text for the moment, exactly as the script writes it:
  `"after the repayment"` on `repaid`, `"mock price when the auction began"`
  then `"after the mock price was put back"` on `liquidated`, `"after the
  unfreeze"` on `frozen`, and `"at the price when the shares were taken back"`
  on `clawback`.
- `priceTx`: the transaction that set this mock price. Every `1.00` names the
  same transaction, the one that put the price back after Q2.
- `values`: an object keyed by every party in `net`, with signed decimal
  strings. The parser computes every value from `net` and rejects any mismatch
  or non-zero sum, so a mix of cash and share values cannot hide in the file.

Each `failedAttempts` entry has exactly:

- `attempt`: numbered from 1 without a gap.
- `reason`: `quote_never_made` or `quote_expired` on any ending;
  `repay_window_missed` or `closed_by_somebody_else` on `repaid`;
  `liquidation_window_missed` on `liquidated`; `freeze_window_missed` on
  `frozen`; `take_back_window_missed` on `clawback`.
- `txHash`: the transaction that closed that loan or, for `quote_expired`,
  cancelled the quote. It is `null` only for `quote_never_made`.

No transaction may appear twice among the fees, closes, failed attempts, price
changes and the steps of the four main loans, except the shared price change to
`1.00`.

`net` must also be possible for the ending it names. The verifier accepts only
loans of 850 USDC against 1,000 shares and a debt of 850 to 860 USDC at the
close, so:

- On every ending the lenders gain 0 to 10 USDC and the issuer has no USDC.
- `repaid`: the buyer's USDC equals the fee and no shares change hands.
- The other three: the borrower keeps 850 USDC less the fee and gives up 1,000
  shares. The buyer receives them on `liquidated` and `frozen`, the issuer on
  `clawback`.

`totals` must list exactly the same units as `net` and each value must be
zero after the amounts add up. A missing ending, an unknown field, a fee
that does not follow the terms, a wrong unit, a negative or malformed decimal, a valuation that does not
equal the cash plus shares at its named price, or totals that do not add up
are rejected.

## One valid example

This is the `quoteLoans` part of the local run `20261224093058-dbd540`, as
`scripts/export_quote_loans.py` wrote it and as the paid buyer fixture uses it.
It ran on a local network, not on public testnet.

```json
{
  "terms": {
    "reserve": { "amount": "860.0000000", "unit": "USDC" },
    "sharePrice": "1.00",
    "takeoverPrice": "0.99415"
  },
  "loans": {
    "repaid": {
      "fee": { "amount": "0.1413699", "unit": "USDC" },
      "daysQuoted": 1,
      "daysHeld": 1,
      "heldSeconds": 2095,
      "lockedSeconds": 2108,
      "feePaid": { "at": "2026-12-24T09:33:47Z", "txHash": "e351fea238a2bd4adac0b81a80578fb7fd4929bb93c5fa2643912ada3c9d4e36" },
      "closed": { "at": "2026-12-24T10:08:42Z", "txHash": "84348faab92b4e90c4100a4dcc01d806293fe7e2feba18ea61fedafd7c30dcc7", "by": "borrower" },
      "net": {
        "borrower": { "label": "Borrower", "amounts": { "USDC": "-0.1420097", "GATED": "0.0000000" } },
        "buyer": { "label": "Buyer", "amounts": { "USDC": "0.1413699", "GATED": "0.0000000" } },
        "lenders": { "label": "Lenders", "amounts": { "USDC": "0.0006398", "GATED": "0.0000000" } },
        "issuer": { "label": "Issuer", "amounts": { "USDC": "0.0000000", "GATED": "0.0000000" } }
      },
      "valuations": [
        { "sharePrice": "1.00", "when": "after the repayment", "priceTx": "8c63ed6d686268147e22a447dc47f85351a6025705283bee6c5186419fbf496b", "values": { "borrower": "-0.1420097", "buyer": "0.1413699", "lenders": "0.0006398", "issuer": "0.0000000" } }
      ],
      "failedAttempts": [],
      "totals": { "USDC": "0.0000000", "GATED": "0.0000000" }
    },
    "liquidated": {
      "fee": { "amount": "0.1413699", "unit": "USDC" },
      "daysQuoted": 1,
      "daysHeld": 1,
      "heldSeconds": 36,
      "lockedSeconds": 46,
      "feePaid": { "at": "2026-12-24T09:32:19Z", "txHash": "da063d0414ecd005c93192a9d6e3f3ecfc6a2d990e9eebca2e2c41c53c9039e5" },
      "closed": { "at": "2026-12-24T09:32:55Z", "txHash": "e581ae1c318123249c04b359e36f500cbe8af730cc23ff3eabc9729a64b432d6", "by": "stranger" },
      "net": {
        "borrower": { "label": "Borrower", "amounts": { "USDC": "849.8586301", "GATED": "-1000.0000000" } },
        "buyer": { "label": "Buyer", "amounts": { "USDC": "-849.8586404", "GATED": "1000.0000000" } },
        "lenders": { "label": "Lenders", "amounts": { "USDC": "0.0000103", "GATED": "0.0000000" } },
        "issuer": { "label": "Issuer", "amounts": { "USDC": "0.0000000", "GATED": "0.0000000" } }
      },
      "valuations": [
        { "sharePrice": "0.90", "when": "mock price when the auction began", "priceTx": "63c55fe320586ce6b815b132c5b045c60d792d59ad86424a1019f4171e5f5096", "values": { "borrower": "-50.1413699", "buyer": "50.1413596", "lenders": "0.0000103", "issuer": "0.0000000" } },
        { "sharePrice": "1.00", "when": "after the mock price was put back", "priceTx": "8c63ed6d686268147e22a447dc47f85351a6025705283bee6c5186419fbf496b", "values": { "borrower": "-150.1413699", "buyer": "150.1413596", "lenders": "0.0000103", "issuer": "0.0000000" } }
      ],
      "failedAttempts": [],
      "totals": { "USDC": "0.0000000", "GATED": "0.0000000" }
    },
    "frozen": {
      "fee": { "amount": "0.1413699", "unit": "USDC" },
      "daysQuoted": 1,
      "daysHeld": 1,
      "heldSeconds": 1560,
      "lockedSeconds": 1584,
      "feePaid": { "at": "2026-12-24T10:07:36Z", "txHash": "127da3c96d09c34a9c10cd61cc7583150ec9ed86d4af9bf2a4e01f4786845723" },
      "closed": { "at": "2026-12-24T10:33:36Z", "txHash": "6488e699aa73e44a6debba02f18a7d08154aa57cf9f8f99f454a63eae027aa0b", "by": "stranger" },
      "net": {
        "borrower": { "label": "Borrower", "amounts": { "USDC": "849.8586301", "GATED": "-1000.0000000" } },
        "buyer": { "label": "Buyer", "amounts": { "USDC": "-849.8590722", "GATED": "1000.0000000" } },
        "lenders": { "label": "Lenders", "amounts": { "USDC": "0.0004421", "GATED": "0.0000000" } },
        "issuer": { "label": "Issuer", "amounts": { "USDC": "0.0000000", "GATED": "0.0000000" } }
      },
      "valuations": [
        { "sharePrice": "1.00", "when": "after the unfreeze", "priceTx": "8c63ed6d686268147e22a447dc47f85351a6025705283bee6c5186419fbf496b", "values": { "borrower": "-150.1413699", "buyer": "150.1409278", "lenders": "0.0004421", "issuer": "0.0000000" } }
      ],
      "failedAttempts": [
        { "attempt": 1, "reason": "freeze_window_missed", "txHash": "eff5d26f664fef2243ce94ddb7a23fc02cc310bb812f7ee7a56e3ff9784080e1" }
      ],
      "totals": { "USDC": "0.0000000", "GATED": "0.0000000" },
      "untilUnfreeze": { "USDC": "-849.8590722", "frozenShares": "1000.0000000" }
    },
    "clawback": {
      "fee": { "amount": "0.1413699", "unit": "USDC" },
      "daysQuoted": 1,
      "daysHeld": 1,
      "heldSeconds": 1193,
      "lockedSeconds": 1202,
      "feePaid": { "at": "2026-12-24T09:33:15Z", "txHash": "6996e8c55c7222dfcc593c3f7719d231c7c70f6bb57cdb25f81ca92c68bbfcb7" },
      "closed": { "at": "2026-12-24T09:53:08Z", "txHash": "a237772ce54cf48e4d5e2ca752c23e3464aa6ce6585e655c9877d252149425bc", "by": "stranger" },
      "net": {
        "borrower": { "label": "Borrower", "amounts": { "USDC": "849.8586301", "GATED": "-1000.0000000" } },
        "buyer": { "label": "Buyer", "amounts": { "USDC": "-849.8590021", "GATED": "0.0000000" } },
        "lenders": { "label": "Lenders", "amounts": { "USDC": "0.0003720", "GATED": "0.0000000" } },
        "issuer": { "label": "Issuer", "amounts": { "USDC": "0.0000000", "GATED": "1000.0000000" } }
      },
      "valuations": [
        { "sharePrice": "1.00", "when": "at the price when the shares were taken back", "priceTx": "8c63ed6d686268147e22a447dc47f85351a6025705283bee6c5186419fbf496b", "values": { "borrower": "-150.1413699", "buyer": "-849.8590021", "lenders": "0.0003720", "issuer": "1000.0000000" } }
      ],
      "failedAttempts": [],
      "totals": { "USDC": "0.0000000", "GATED": "0.0000000" }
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

The paid buyer has its own tab, "Paid buyer", at `/app?loan=paid`. The page says
that the share price is a mock our team sets and that our team runs every
account in the run. A `stranger` is shown as a separate test account. An
`outsider` is shown as an account
outside the run, and the page adds that the file does not say whose account it
is and that it may be our own keeper. The table shows how long each loan was open
(`heldSeconds`), how long the cash was locked (`lockedSeconds`), who closed it,
and cash and shares as separate movements, never a total that already counts
the shares. It rounds to two decimals in the table and keeps seven decimals in
the folded details, which also hold the transactions of the fee, the close and
the mock prices. Failed attempts are listed under the table when there are any.
On the frozen loan the page says what the buyer was out until the unfreeze. The
fee uses `daysQuoted`. The page also shows the 860 USDC reserve
from `terms.reserve`, the price fall sentence computed from `terms.sharePrice`
and `terms.takeoverPrice`: "If the share price falls about 0.6% (to 0.99415 or
lower), anyone can start an auction and then close the loan. Unless a bidder
takes them first, the buyer gets all the shares for the debt.", and this
summary from the `valuations`:

> On the loan closed during an auction, nobody bid, so the buyer got all 1,000
> shares. On paper, at the mock price, it is ahead by about 50 USDC with shares at
> 0.90 and ahead by about 150 USDC with shares at 1.00. No share was sold. After a
> take-back, the buyer is down by about 850 USDC.
