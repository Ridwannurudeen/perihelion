# Loan evidence file

The four-ending screen at `/app?loan=frozen` (also `repaid`, `liquidated`, `clawback`) reads one build-time file, `deployments/loan-evidence.json`. The exporter below writes it after the loans have run. The file is embedded by Vite and validated by `web/src/lib/loan-evidence.ts`. A missing file shows "The loans have not run yet." An invalid file shows "Evidence is not available." and no partial result.

## Export

Testnet fresh-market command:

```bash
cd keeper
npm run export-evidence -- --network testnet --market fresh \
  --demo <demo-run-id> --issuer <issuer-run-id> \
  [--quote <quote-run-id>] [--runs-dir <path>] [--expected-revision <commit>] \
  [--rpc-url <url>] [--horizon-url <url>] [--out <path>] [--dry-run]
```

From the repository root, `make export-evidence NETWORK=testnet MARKET=fresh DEMO=<demo-run-id> ISSUER=<issuer-run-id>` does the same (`QUOTE=` passes `--quote`).

`--market fresh` reads `deployments/runs-fresh`; without it the exporter reads `deployments/runs`. The four-ending mode runs `verify-demo` on the demo run and the issuer-loans verifier on the issuer run in-process, using the verifier's network endpoints. It writes nothing unless both reports are `PASS`, every check passed, no check was left unchecked offline, and no check source is `unavailable`. The finished file must also pass the site parser, `web/src/lib/loan-evidence.ts`, which the exporter loads itself (Node 24 reads the TypeScript file directly). The default output is `deployments/loan-evidence.json`. Single-run `--run` / `--network` mode still writes `deployments/evidence.json` for the Status page.

**Pending redemption.** If `redemption_completion` is the only unfinished check, the demo run has a recorded request and no completion, and a live RPC read of the cover's `Redeem(holder)` entry confirms the same request (holder, amount, minimum payout and ready ledger), the exporter writes the four loans with the liquidated loan marked `redemption: { status: "pending", requestTx, readyLedger, earliestCompletionTime }`. The cover's temporary GATED balance is accepted only for that pending liquidated loan. The verifier entry for the demo run then says `PENDING`, and the exporter prints `PENDING` for that run, not `PASS`. `earliestCompletionTime` is an estimate from the usual ledger speed; `readyLedger` is exact. Any other unfinished check blocks the export. After completion, a new export replaces the file without the pending marker.

**Paid-buyer run.** When `scripts/demo-quote.sh` has finished, add its run with one command, from the repository root on Linux or in WSL:

```bash
make export-evidence NETWORK=testnet MARKET=fresh DEMO=<demo-run-id> ISSUER=<issuer-run-id> QUOTE=<quote-run-id>
```

Do it within 7 days of the run, while the network still serves the metadata of its transactions. The exporter runs `python3 scripts/export_quote_loans.py <run dir>`, which needs `stellar-cli` and, on testnet, the market file `scripts/testnet/fresh.env`. That script compares every transaction of the run with the network. Its two parts go into `verifier.quote` and `quoteLoans` unchanged. The exporter writes nothing and leaves an existing file as it is when the script ends with any other code than 0 (75 means the network did not answer, so try again), when its output is not the full export of that run, or when the run is on another network, another market or another commit. Without `--quote`, `quoteLoans` is `null` and the site shows nothing about paid loans. An export without `--quote` refuses to replace a file that already has paid loans, because after about 7 days that run cannot be exported again. Any later export, for example after a redemption completes, needs `QUOTE=` too. To drop the paid loans on purpose, move the old file away first. The fields are described in `docs/quote-loans-format.md`.

**Before a release.** The site parser cannot see an invented transaction hash or a dropped failed attempt. While the network still serves the run's metadata, compare the finished file with the run once more. It must exit 0:

```bash
python3 scripts/export_quote_loans.py deployments/runs-fresh/testnet-<quote-run-id> --check deployments/loan-evidence.json
```

## Shape

Top level: `schemaVersion` (1), `kind` (`loan-evidence`), `network` (`local` or `testnet`), `generatedAt` (when the runs were last updated), `exportedAt` (when the exporter wrote the file), `sourceRevision` (40 hex), `contracts`, `wasmHashes`, `verifier` (`demo`, `issuer`, optional `quote`, each with `run`, `result: "PASS"`, `offline: false` and `checks: {passed,total}`; only `demo` may instead have `result: "PENDING"` with `pending: ["redemption_completion"]`, and only together with a pending `redemption` on the liquidated loan), `loans` (`repaid`, `liquidated`, `frozen`, `clawback`), `quoteLoans` (null or typed quote data). A local fixture may carry `fixtureNote`; a file with `fixtureNote` is refused when its network is `testnet`.

Each loan has `ending`, `facts` with units, `roles` (role and Stellar address), `steps` in ledger order (`kind`, `label`, `time`, `ledger`, `txHash`), token `flows` (`step`, `from`, `to`, `amount`, `unit`), `net` per party (`amounts` by unit) and `totals`. The liquidated loan also has `debt`, described below. A pending liquidated loan also has `redemption` with `status: "pending"`, `requestTx`, `readyLedger` and `earliestCompletionTime` (UTC). Amounts are decimal strings with at most 7 decimal places. Hashes are 64 hex characters. Receipt times read from RPC as epoch seconds are converted to ISO strings. `escrow` must net to zero. `cover` must also net to zero, except GATED on a liquidated loan whose redemption is pending; then its positive GATED balance appears as a `cover` net line labelled "Redemption pool". Party net lines must match the flows, `totals` must match the net lines and be `0`, and facts are recomputed from flows:

- `reserve`: USDC buyer to escrow on `open`
- `borrowed`: USDC lenders to borrower on `borrow`
- `collateral`: GATED borrower to escrow on `borrow`
- `buyerReturned`: USDC escrow to buyer
- `buyerShares`: GATED escrow to buyer
- `lendersNet`: lending pool's USDC net; it must not be negative for `repaid`, `frozen` or `clawback`
- `backstopAbsorbed`: the debt that moved to Blend's backstop, worked out from `debt` (`0` for the other endings)
- `sharesTakenBack`: GATED escrow to issuer on `clawback`

`debt` follows the liquidated loan's Blend debt through the pool's own events, in step order. Each entry has `kind`, `txHash`, `amount` (USDC), `dTokens` (Blend's debt shares) and `dRate` (the pool's USDC debt rate stored by that transaction, scaled by 10^12). `borrowed` comes from the `borrow` event, `repaid` from each `repay` event and `moved` from the `bad_debt` event in the settle receipt. The `bad_debt` event carries only debt shares, so its amount is `dTokens * dRate / 10^12`, rounded up as Blend rounds debt. The exporter and the site parser both refuse the file unless:

- the shares borrowed equal the shares repaid plus the shares moved, exactly
- each amount fits its shares at that rate, within Blend's rounding, and the rate never falls
- the pool's USDC net equals what was repaid less what was borrowed, less at most the interest the bidder's supplied USDC could earn
- `backstopAbsorbed` equals the moved amount and is not more than was borrowed

The exporter also compares the demo script's own `backstopAbsorbed` reading with the receipts. It may be one stroop lower, or higher only by the interest the backstop's debt could earn between the first and last receipt.

A pending `redemption` requires a `redeem_request` step with the same transaction hash, no `redeem_complete` step, a cover GATED balance above zero, and `readyLedger` equal to the request ledger plus 17,280. The exporter refuses a repaid, frozen or taken-back loan whose lenders end below zero, and so does the site parser.

Required step kinds in order:

- `repaid`: `open`, `borrow`, `repay`
- `liquidated`: `open`, `borrow`, `liquidation`, `settle`
- `frozen`: `open`, `borrow`, `freeze`, `settle`, `claim_cash`, `reauthorize`, `claim_shares`
- `clawback`: `open`, `borrow`, `clawback`, `settle`

One build uses one market. `MARKET=fresh` builds the whole site from `deployments/fresh.json`; `MARKET=testnet` builds it from `deployments/testnet.json`. The fresh file is absent from a checkout without the live market's records. Without either, the build uses `deployments/testnet.json`, or `fresh.json` when that is the only one, and a release build stops when both exist. Any other value stops the build. The console and status page load the chosen file at `/deployments/testnet.json`, and the other market's file is not published. A release build also refuses `deployments/evidence.json` when a recorded loan has no transaction in the market's last demo run or in the accepted loan evidence, and leaves out title history recorded on another title desk.

`web/src/lib/site-build.ts` refuses a release build when the file is malformed, when its network is not `testnet`, or when its contract ids do not match the market's deployment file (see above). A release build also refuses wasm hashes that are not the released ones in `deployments/release.json` and an export time after the build. In every build, a file that is not valid JSON or testnet evidence from another market stops the build. The parser refuses a transaction listed for two loans, an all-zero hash and a step dated after the runs. These checks catch a stale, mixed up or edited file. They do not prove a run: only the verifier, which reads the transactions from the network, does that.

## Screen

`web/src/LoanEvidence.tsx` shows one ending at a time: a plain headline, one sentence on why it matters, one result card, the steps in order, the net table, the plain facts and a closed Accounts section. A fifth tab, "Paid buyer" at `/app?loan=paid`, shows only when the file has `quoteLoans`; without it the address shows the frozen loan.

Every result sentence is computed from the file. "The lenders were repaid in full" shows only when the lending pool's USDC net is not negative. The liquidated loan says how much the locked cash repaid, how much debt moved to Blend's backstop without being paid in this loan, and what that means for the lenders, in the same card and size as the good news, and labels the pool row "Lending pool". A pending liquidation shows "Redemption pending" with its request transaction, about when it can complete, and when the file was exported.

Amounts are shown whole or with two decimals; the closed "Exact amounts, seven decimals" section has every net amount in full. Each step has a plain label with its amount taken from the file, the record's own label as small text, with "separate test account" for "stranger", and, on testnet, a "View transaction" link. The key step of each ending is marked in the list. The shares are called shares in prose, with the unit GATED explained once as test shares. With no file, the page says the loans have not run yet, describes what the four endings will show and links to what is proven today, with no date.

## Local test fixture

`web/src/lib/fixtures/loan-evidence-local.json` is local test data, not an exporter run. It mixes two recorded local runs from different source revisions and covered-escrow wasm hashes (`local-20261220145120-fe5a6b` for loans A and B, `local-20261222155123-ea8f72` for loans C and D) that the exporter itself refuses to merge, and its verifier results (`1 of 1 checks`) and export time were typed in by hand, not produced by a verifier run. The fixture carries a `fixtureNote` saying so, and the page shows that note in File details. It is clearly labelled as local test data by the screen. To preview or build with it:

```bash
cd web
LOAN_EVIDENCE_FILE=src/lib/fixtures/loan-evidence-local.json npm run dev
LOAN_EVIDENCE_FILE=src/lib/fixtures/loan-evidence-local.json npm run build
```

When a matched pair of runs exists (the loans lane produces one in its rehearsal), replace the fixture with a real export. Without `LOAN_EVIDENCE_FILE`, the build reads `deployments/loan-evidence.json` when present and otherwise shows the not-run-yet state. The screen labels test assets, the mock price and accounts run by our team; it does not claim a real issuer, buyer or lender took part, or that an outside audit was done.
