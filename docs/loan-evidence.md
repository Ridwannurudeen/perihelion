# Loan evidence file (`deployments/loan-evidence.json`)

The four-ending screen at `/app?loan=frozen` (also `repaid`, `liquidated`, `clawback`) reads one build-time file, `deployments/loan-evidence.json`. The file is embedded by Vite and validated by `web/src/lib/loan-evidence.ts`. A missing file shows "The loans have not run yet." An invalid file shows "Evidence is not available." and no partial result.

## Export

Testnet fresh-market command:

```bash
cd keeper
npm run export-evidence -- --network testnet --market fresh \
  --demo <demo-run-id> --issuer <issuer-run-id> \
  [--quote <quote-run-id>] [--runs-dir <path>] [--expected-revision <commit>] \
  [--rpc-url <url>] [--horizon-url <url>] [--out <path>] [--dry-run]
```

`--market fresh` reads `deployments/runs-fresh`; without it the exporter reads `deployments/runs`. The four-ending mode runs `verify-demo` on the demo run and the issuer-loans verifier on the issuer run in-process, using the verifier's network endpoints. It writes nothing unless both reports are `PASS`, every check passed, no check was left unchecked offline, and no check source is `unavailable`. The default output is `deployments/loan-evidence.json`. Single-run `--run` / `--network` mode still writes `deployments/evidence.json` for the Status page.

**Pending redemption.** If `redemption_completion` is the only unfinished check, the demo run has a recorded request and no completion, and a live RPC read of the cover's `Redeem(holder)` entry confirms the same request (holder, amount, minimum payout and ready ledger), the exporter writes the four loans with the liquidated loan marked `redemption: { status: "pending", requestTx, readyLedger, earliestCompletionTime }`. The cover's temporary GATED balance is accepted only for that pending liquidated loan. Any other unfinished check blocks the export. After completion, a new export replaces the file without the pending marker.

`--quote` is a typed placeholder. The exporter refuses kind `quote-loans` with a clear message until that verifier exists; `quoteLoans` is written as `null`. When a quote-loans verifier and run arrive, the exporter can fill `verifier.quote` and `quoteLoans.loans.{repaid,liquidated,frozen,clawback}` with `fee`, `daysQuoted`, `daysHeld`, `net` and `totals`.

## Shape

Top level: `schemaVersion` (1), `kind` (`loan-evidence`), `network` (`local` or `testnet`), `generatedAt`, `sourceRevision` (40 hex), `contracts`, `wasmHashes`, `verifier` (`demo`, `issuer`, optional `quote`, each with `run`, `result: "PASS"`, `offline: false`, `checks: {passed,total}`, and optional `pending` when `redemption_completion` is the one pending check), `loans` (`repaid`, `liquidated`, `frozen`, `clawback`), `quoteLoans` (null or typed quote data). A local fixture may carry `fixtureNote`; a file with `fixtureNote` is refused when its network is `testnet`.

Each loan has `ending`, `facts` with units, `roles` (role and Stellar address), `steps` in ledger order (`kind`, `label`, `time`, `ledger`, `txHash`), token `flows` (`step`, `from`, `to`, `amount`, `unit`), `net` per party (`amounts` by unit) and `totals`. A pending liquidated loan also has `redemption` with `status: "pending"`, `requestTx`, `readyLedger` and `earliestCompletionTime` (UTC). Amounts are decimal strings with at most 7 decimal places. Hashes are 64 hex characters. Receipt times read from RPC as epoch seconds are converted to ISO strings. `escrow` must net to zero. `cover` must also net to zero, except GATED on a liquidated loan whose redemption is pending; then its positive GATED balance appears as a `cover` net line labelled "Redemption pool". Party net lines must match the flows, `totals` must match the net lines and be `0`, and facts are recomputed from flows:

- `reserve`: USDC buyer to escrow on `open`
- `borrowed`: USDC lenders to borrower on `borrow`
- `collateral`: GATED borrower to escrow on `borrow`
- `buyerReturned`: USDC escrow to buyer
- `buyerShares`: GATED escrow to buyer
- `lendersNet`: lending pool's USDC net; it must not be negative for `repaid`, `frozen` or `clawback`
- `backstopAbsorbed`: the amount Blend's backstop absorbed, recorded from the liquidated run (`0` for the other endings)
- `sharesTakenBack`: GATED escrow to issuer on `clawback`

A pending `redemption` requires a `redeem_request` step with the same transaction hash, no `redeem_complete` step, a cover GATED balance above zero, and `readyLedger` equal to the request ledger plus 17,280. The exporter refuses a repaid, frozen or taken-back loan whose lenders end below zero, and so does the site parser.

Required step kinds in order:

- `repaid`: `open`, `borrow`, `repay`
- `liquidated`: `open`, `borrow`, `liquidation`, `settle`
- `frozen`: `open`, `borrow`, `freeze`, `settle`, `claim_cash`, `reauthorize`, `claim_shares`
- `clawback`: `open`, `borrow`, `clawback`, `settle`

`web/src/lib/site-build.ts` refuses a release build when the file is malformed, when its network is not `testnet`, or when its contract ids do not match the market's deployment file (`deployments/testnet.json`, or `deployments/fresh.json` for `MARKET=fresh`). A local-network file or a relabelled fixture can never ship as testnet evidence.

## Screen

`web/src/LoanEvidence.tsx` renders each ending with a plain-language headline and why-it-matters sentence, then the result cards, an ordered step list and the net table. Result sentences are computed from the file: the repaid-in-full card shows only when the lending pool's USDC net is not negative, and the paid-buyer card lists only the paid endings whose lending pool ended at or above zero. The liquidated loan names the backstop amount ("Blend's own safety fund covered X USDC") in the same card size as the good news and labels the pool row "Lending pool". A pending liquidation shows "Redemption pending" with its request transaction and earliest completion time. Each step has a plain label with its amount taken from the file, the original record label as small secondary text, and an underlined "View transaction" link with a screen-reader label on testnet. The key step of each ending is marked in the list and called out under the headline. The shares are called shares in prose, with the unit GATED explained once as test shares. A tiny interest figure is named as interest together with how long the loan was open, computed from the step times. Accounts sit in a closed Accounts section. With no file, the page says the loans have not run yet, describes what the four endings will show and links to what is proven today, with no date.

## Local test fixture

`web/src/lib/fixtures/loan-evidence-local.json` is local test data, not an exporter run. It mixes two recorded local runs from different source revisions and covered-escrow wasm hashes (`local-20261220145120-fe5a6b` for loans A and B, `local-20261222155123-ea8f72` for loans C and D) that the exporter itself refuses to merge, and its verifier results (`1 of 1 checks`) were typed in by hand, not produced by a verifier run. The fixture carries a `fixtureNote` saying so, and the page shows that note in File details. It is clearly labelled as local test data by the screen. To preview or build with it:

```bash
cd web
LOAN_EVIDENCE_FILE=src/lib/fixtures/loan-evidence-local.json npm run dev
LOAN_EVIDENCE_FILE=src/lib/fixtures/loan-evidence-local.json npm run build
```

When a matched pair of runs exists (the loans lane produces one in its rehearsal), replace the fixture with a real export. Without `LOAN_EVIDENCE_FILE`, the build reads `deployments/loan-evidence.json` when present and otherwise shows the not-run-yet state. The screen labels test assets, the mock price and accounts run by our team; it does not claim a real issuer, buyer or lender took part, or that an outside audit was done.
