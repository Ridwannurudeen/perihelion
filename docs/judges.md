# Two-minute check for a judge

The two-minute route below uses links only. It needs no wallet, account, clone or build. The full build is separate and takes longer; honest timings are at the end.

**Status on 22 December 2026:** the covered market is not deployed on public testnet yet. Local gate tests against Blend v2's pinned wasm and a local-network rehearsal are the covered-loan evidence. Recorded public testnet runs cover gate (a) (a direct loan with raw TGATE, not the cover), gate (f) (title mode) and gate (ctl) (issuer controller with a stand-in cover). NOTE is deployed on testnet and its Blend reserve is queued to unlock at `2026-12-26T13:47:55Z`. There is no covered-loan transaction on a public network yet. That 26 December pool's price feed has 7 decimals and it lists the raw shares, so with the frozen contracts it cannot run a covered loan; covered loans will run on a new pool with a price feed of at least 14 decimals.

## The two-minute route

| Time | Open this | What it shows | What it does not prove |
|---|---|---|---|
| 0:00 | [docs/submission.md](submission.md), then the flow in [docs/reference-architecture.md](reference-architecture.md) | The one-screen claim: if the issuer freezes or takes back the shares, the lender can still be repaid from cash an approved buyer locked before the loan opened. The borrower's gated shares stay in a per-loan escrow; Blend sees only the restricted NOTE receipt. | A design and local-test claim, not a public-network loan. No user, buyer or issuer has signed up. |
| 0:30 | [Live app](https://perihelion.gudman.xyz), [status page](https://perihelion.gudman.xyz/status), or the same app locally from [web/README.md](../web/README.md) | The interface loads read-only. The status page shows recorded testnet gates and marks every covered-loan cell pending until a verified run exists; it does not invent values. | A read-only preview is not a working covered market on testnet. |
| 0:50 | One recorded transaction: [gate (a) borrow on Stellar Expert](https://stellar.expert/explorer/testnet/tx/896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405), [NOTE deployment](https://stellar.expert/explorer/testnet/tx/4af80239b0d1a2ffe4f158061f9d1ea8c601303a79ad8d09183a974e20edab4b), [reserve queue](https://stellar.expert/explorer/testnet/tx/e553a00ec7752c82f66fcdf46af26b90916b407faadc9fa5eeed3ae30b062bec) | A pool from Blend's official testnet factory borrowed 100 USDC against 1,000 raw TGATE. NOTE exists on testnet and the reserve update was queued on 19 December. | Gate (a) lists raw TGATE directly and is not a covered loan. The NOTE build on testnet predates the current amount checks. The queue is not applied yet. |
| 1:10 | [docs/conformance.md](conformance.md), then [gates/src/attacks.rs](../gates/src/attacks.rs) and [gates/src/audit.rs](../gates/src/audit.rs) | Local tests against pinned Blend v2 wasm show a covered loan opening, borrowing, repaying and settling with the escrow deauthorized or shares clawed back; a clawback on one loan leaves other borrowers and buyers untouched; and the issuer never authorizes the pool for the gated shares. | Local test results, not public testnet transactions. They do not replace an independent audit or a live run. A plain Blend borrower can already repay during a freeze; the difference is the cash behind the loan when shares are taken back or cannot be delivered. |
| 1:30 | [docs/market.md](market.md) and the dated [holder scan output](../scripts/market/holder-scan-2026-12-22.json) | The first target is WisdomTree's WTGX: all three issuer controls are on, and on 592 of 594 funded accounts the account's own key can approve a loan. The issuer must still authorize each escrow. BENJI is much larger, but on every funded account the holder's own key has no signing power, so whoever runs the shared outside keys must open the loan. Spiko needs an adapter. Rivals and the current Blend v2.1 relaunch are named with sources. | Market size and holder counts do not prove a borrower or a reserve buyer wants the loan. None has signed up. |
| 1:45 | [SECURITY.md](../SECURITY.md) and the limits in [docs/submission.md](submission.md) | Two automated reviews by AI agents, no human audit. The submission states what is mocked, that a late outsider fill can move part of the loss to Blend's backstop depositors, and that no regulated issuer is integrated. | Honesty about limits is not a security guarantee. |

## Evidence table

| Evidence | Where to look | What it proves | What it does not prove |
|---|---|---|---|
| **Public testnet, recorded** | [docs/GATES.md](GATES.md), [docs/testnet/gate-a.md](testnet/gate-a.md), [docs/testnet/gate-f.md](testnet/gate-f.md), [docs/testnet/gate-ctl.md](testnet/gate-ctl.md), `scripts/testnet/*.txs` | An official-factory pool borrowed against raw TGATE (gate a); title mode produced real `deliver` verdicts (gate f); the issuer controller passed on a fresh `TCTL` asset with a stand-in cover (gate ctl). NOTE deployed and its reserve queue is recorded. | No covered loan, no cover, no covered escrow and no governor on testnet. Gate (a) is direct collateral. Gate (f) used an older title-escrow artifact and predates current underwriter checks. Gate (ctl) used a stand-in cover. |
| **Local gate tests** | [docs/conformance.md](conformance.md), [SECURITY.md](../SECURITY.md), [gates/src/](../gates/src/) (264 tests) and [contracts/](../contracts/) (92 unit tests) | Covered-loan mechanics against unmodified pinned Blend wasm: per-loan reserve, restricted NOTE, settlement during escrow or cover deauthorization, clawback isolation, reserve-quote, dealer exit, auction timing, governor bounds, issuer controller and property tests. | Local only, not testnet. Most tests mock signatures (some use real authorization entries and mock only the caller). The mock price oracle is controlled by the team; there is no production price guard. |
| **Local Stellar network demo** | [docs/local-demo.md](local-demo.md), [docs/testnet/runbook-dec26.md](testnet/runbook-dec26.md) | On 21 December a local-network run completed the two-loan story, stranger settlement, buyer claim, redemption request, completion after 17,280 ledgers and title delivery (console log only; the run directory was not kept and the run has not been repeated at the current commit). | Local network only, not public testnet. The log is not a retained artifact. |
| **Read-only verifier** | [keeper/src/verify-demo.ts](../keeper/src/verify-demo.ts), `make verify-demo` | Checks a recorded run read-only: source revision, network, contract identities, receipts, token movements, buyer cap, stranger settlement, bidder authorization, redemption timeline and payout. It labels each result as `live`, `archived`, `observed`, `simulated` or `unavailable`. | Exercise on a local run at commit `9056776` only (`docs/local-demo.md`); not repeated since `aa2cd06` and not run on a recorded testnet covered-market run. The Status page trace shows pending until a verified evidence file exists. |
| **Local-only experiments** | [docs/conformance.md](conformance.md) section 3 and 4, [docs/ECONOMICS.md](ECONOMICS.md) | Reserve-quote (17 tests, mocked auth trees), dealer-exit (29 tests, per-quote holders) and advisory valuation guard (32 tests) exist as experiments. The quote pays 17 USDC on an 850 USDC loan against a 1,000 USDC reserve in local tests. | All three are local-only, not deployed, not part of the testnet plan, and have no keeper or web integration. The valuation guard is advisory and bypassable. |
| **Market scan** | [scripts/market/holder_scan.py](../scripts/market/holder_scan.py), [dated output](../scripts/market/holder-scan-2026-12-22.json) | Anyone can rerun the WTGX and BENJI issuer flags, holder counts, balances and signing analysis from public Horizon. | Public ledger facts only; no demand, user, buyer or issuer commitment. |
| **Reviews** | [SECURITY.md](../SECURITY.md) | Automated reviews by AI agents on 19 December, findings and limits recorded. | No human audit. One review's adversarial verification step failed to start, so some of its findings are recorded as unverified; do not treat the contracts as production-ready. |

## Full build, separate from the two-minute check

Use Linux or WSL Ubuntu. The Windows MSVC linker is not installed on the build machine. You need Rust 1.99.1 with `wasm32v1-none`, Stellar CLI 30.0.1, GNU Make, Git, Python 3, Bash, curl and `sha256sum`/`cmp`. The web app and keeper add Node 24 and npm 11; the local demo adds Docker.

```bash
export CARGO_TARGET_DIR="$HOME/perihelion-target"
make verify
cargo test -p gates -- --test-threads=4
cargo test --workspace --exclude gates
```

`make verify` checks the pinned Blend wasm hashes against `blend-wasm/SHA256SUMS`, rebuilds the seven contract wasm packages with `--locked`, compares the `covered-escrow`, `title-escrow` and `dealer-holder` artifacts with the checked-in fixtures, and runs `scripts/verify-release.py` against `deployments/release.json`. It does not run the gate tests.

**Honest timings.** On the project's GitHub Actions `ubuntu-latest` runner on 21 December 2026, the gate suite (212 tests, 4 threads) took about 13.5 minutes; a cold build including toolchain, wasm target, Stellar CLI and crate downloads is longer. An older 121-test gate run took about 2.6 minutes on a warm local WSL cache, so a fast machine with a warm cache is quicker, but budget 15 to 30 minutes for a first full build and test on a fresh machine. For current CI status, see the Actions tab.

Run the web and keeper suites separately from their directories:

```bash
cd web && npm ci && npm test && npm run typecheck && npm run build
cd keeper && npm ci && npm test && npm run typecheck && npm run build
```

Allow several minutes for each `npm ci` and test run. `make demo NETWORK=local` runs the full two-loan story on an isolated local Stellar network, but the 17,280-ledger redemption delay is about 4.8 hours at the local 1 second ledger time; do not plan it as a short check. `make verify-demo NETWORK=local` checks a recorded local run read-only when `RUN` is set to its local run id. Use Cargo's exit status directly; a pipe or `grep` can hide a failure.
