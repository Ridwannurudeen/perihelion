# Loan evidence file (`deployments/loan-evidence.json`)

The four-ending screen at `/app?loan=frozen` (also `repaid`, `liquidated`, `clawback`) reads one build-time file, `deployments/loan-evidence.json`. The file is embedded by Vite and validated by `web/src/lib/loan-evidence.ts`. A missing file shows "The loans have not run yet." An invalid file shows "Evidence is not available." and no partial result.

## Export

```bash
cd keeper
npm run export-evidence -- --demo <demo-run-id> --issuer <issuer-run-id> \
  [--quote <quote-run-id>] [--runs-dir <path>] [--expected-revision <commit>] \
  [--rpc-url <url>] [--horizon-url <url>] [--out <path>] [--dry-run]
```

The four-ending mode runs `verify-demo` on the demo run and the issuer-loans verifier on the issuer run in-process, using the verifier's network endpoints. It writes nothing unless both reports are `PASS`, every check passed, no check was left unchecked offline, and no check source is `unavailable`. The default output is `deployments/loan-evidence.json`. Single-run `--run` / `--network` mode still writes `deployments/evidence.json` for the Status page.

`--quote` is a typed placeholder. The exporter refuses kind `quote-loans` with a clear message until that verifier exists; `quoteLoans` is written as `null`. When a quote-loans verifier and run arrive, the exporter can fill `verifier.quote` and `quoteLoans.loans.{repaid,liquidated,frozen,clawback}` with `fee`, `daysQuoted`, `daysHeld`, `net` and `totals`.

## Shape

Top level: `schemaVersion` (1), `kind` (`loan-evidence`), `network` (`local` or `testnet`), `generatedAt`, `sourceRevision` (40 hex), `contracts`, `wasmHashes`, `verifier` (`demo`, `issuer`, optional `quote`, each with `run`, `result: "PASS"`, `offline: false`, `checks: {passed,total}`), `loans` (`repaid`, `liquidated`, `frozen`, `clawback`), `quoteLoans` (null or typed quote data).

Each loan has `ending`, `facts` with units, `roles` (role and Stellar address), `steps` in ledger order (`kind`, `label`, `time`, `ledger`, `txHash`), token `flows` (`step`, `from`, `to`, `amount`, `unit`), `net` per party (`amounts` by unit) and `totals`. Amounts are decimal strings with at most 7 decimal places. Hashes are 64 hex characters. `escrow` and `cover` are transit nodes and must net to zero. Party net lines must match the flows, `totals` must match the net lines and be `0`, and facts are recomputed from flows:

- `reserve`: USDC buyer to escrow on `open`
- `borrowed`: USDC lenders to borrower on `borrow`
- `collateral`: GATED borrower to escrow on `borrow`
- `buyerReturned`: USDC escrow to buyer
- `buyerShares`: GATED escrow to buyer
- `lendersNet`: lenders' USDC net
- `sharesTakenBack`: GATED escrow to issuer on `clawback`

Required step kinds in order:

- `repaid`: `open`, `borrow`, `repay`
- `liquidated`: `open`, `borrow`, `liquidation`, `settle`
- `frozen`: `open`, `borrow`, `freeze`, `settle`, `claim_cash`, `reauthorize`, `claim_shares`
- `clawback`: `open`, `borrow`, `clawback`, `settle`

`web/src/lib/site-build.ts` refuses a release build when the file is malformed or when its network is not `testnet`. A local-network file can never ship as testnet evidence.

## Screen

`web/src/LoanEvidence.tsx` renders each ending with a plain-language headline and why-it-matters sentence, then the result cards, an ordered step list and the net table. Each step has a plain label with its amount taken from the file, the original record label as small secondary text, and an underlined "View transaction" link with a screen-reader label on testnet. The key step of each ending is marked in the list and called out under the headline. The shares are called shares in prose, with the unit GATED explained once as test shares. A tiny interest figure is named as interest together with how long the loan was open, computed from the step times. Accounts sit in a closed Accounts section. With no file, the page says the loans have not run yet, describes what the four endings will show and links to what is proven today, with no date.

## Local test fixture

`web/src/lib/fixtures/loan-evidence-local.json` is local test data built from two recorded local runs (`local-20261220145120-fe5a6b` for loans A and B, `local-20261222155123-ea8f72` for loans C and D). It is clearly labelled as local test data by the screen. To preview or build with it:

```bash
cd web
LOAN_EVIDENCE_FILE=src/lib/fixtures/loan-evidence-local.json npm run dev
LOAN_EVIDENCE_FILE=src/lib/fixtures/loan-evidence-local.json npm run build
```

Without `LOAN_EVIDENCE_FILE`, the build reads `deployments/loan-evidence.json` when present and otherwise shows the not-run-yet state. The screen labels test assets, the mock price and accounts run by our team; it does not claim a real issuer, buyer or lender took part, or that an outside audit was done.
