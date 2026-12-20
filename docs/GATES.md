# Gates

The covered-loan merge goes ahead only if these gates pass. Each local gate is a test in `gates/` that runs against Blend v2's unmodified wasm, pinned in `blend-wasm/` (hashes in `blend-wasm/SHA256SUMS`, matching `testnet.contracts.json` at blend-utils commit `b05242df`).

The asset `GATED` is a Stellar asset whose issuer has auth required, revocable and clawback set.

| Gate | Test | Result | Date |
|---|---|---|---|
| (b) "Before": an unapproved filler wins on a stock pool | `before_unapproved_filler_wins_and_token_stays_in_pool` | **Pass.** After block 200, a stranger with no GATED authorization fills the auction, borrows 100 USDC against the seized position, and cannot withdraw GATED. The pool's GATED balance is unchanged. | 2026-12-18 |
| (c) Covered exit, no auction, one call | `covered_exit_no_auction_is_one_call` | **Pass.** One `settle`: the escrow has no debt and no collateral in the pool, `get_auction` fails, and the escrow holds all the GATED. | 2026-12-18 |
| (c) Covered exit, open auction, one call | `covered_exit_with_open_auction_is_one_call` | **Pass.** A stranger calls `settle` with a live auction. Requests are `[5 Repay, 9 DeleteLiquidationAuction, 3 WithdrawCollateral]`. | 2026-12-18 |
| (d) Revoked buyer | `revoked_buyer_repay_succeeds_and_new_auction_fails` | **Pass.** After `set_authorized(buyer, false)`, `settle` succeeds, `new_auction` fails with error 1211 (InvalidLiquidation), `claim` fails and the GATED stays in the escrow. | 2026-12-18 |
| (e) Restricted note as a Blend reserve | `note_is_accepted_as_blend_reserve` | **Pass.** Blend lists NOTE, which moves only between the pool and holders the cover registers. A registered holder supplies it, borrows, repays and withdraws. An unregistered stranger fills a liquidation and gets the NOTE position, but cannot withdraw NOTE (`NotAllowed`), and the pool's balance is unchanged. Not yet run with the escrow as the note holder. | 2026-12-18 |
| (a) Official factory pool on testnet | `scripts/testnet/gate_a.sh`, [docs/testnet/gate-a.md](testnet/gate-a.md) | **Pass.** Pool `CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2` from Blend's official testnet factory `CDV6RX4C…`: `is_pool` is true, status is 0, and the backstop is at 113.9% of its threshold. A TGATE holder posted 1,000 TGATE and borrowed 100 USDC (tx `896f8693…`). TGATE is a test asset with auth required, revocable and clawback set. The backstop was funded through Blend's testnet faucet in a way Blend does not intend; gate-a.md states this plainly. | 2026-12-18 |
| (f) Title-mode probe, local | `contracts/title-escrow` tests (14) | **Pass.** An unauthorized escrow works as the SAC spender. `probe` always reverts with ProbeOk (9001) and changes nothing. If the borrower is deauthorized, the probe gives ProbeOk, so the fault is on the borrower's side. The underwriter's side fails with an exact SAC code: frozen #11, shares moved or clawed back #10, allowance revoked or expired #9. Every function needs the desk's auth, `pull` runs at most once, and zero or negative amounts are rejected. | 2026-12-18 |
| (f) Title-mode probe, testnet | `contracts/title-desk`, `scripts/testnet/gate_f.sh`, [docs/testnet/gate-f.md](testnet/gate-f.md) | **Pass.** `TitleDesk.deliver` runs pull and probe in one call and returns a verdict, so every outcome is a real transaction. With real classic accounts: sell-offer lock gives UnderwriterSide (#10, #10); B's trustline limit gives BorrowerSide (#10, 9001); B with no trustline gives BorrowerSide (#13, 9001); the happy path gives Delivered; a retry gives Inconclusive (#9003); an escrow the desk did not deploy is rejected (9101). The rule: only allowlisted SAC codes {6, 9, 10, 11, 13} assign a side, and anything else is Inconclusive. `balance(U) >= N` does not prove collateral, because an open offer locks shares without lowering it. Open requirements that no code enforces yet: U must not be the issuer (U = issuer mints), and SDEX liabilities. | 2026-12-19 |

Supporting tests, all passing: `reserve_covers_one_loan_only`, `stranger_cannot_force_a_healthy_loan_to_exit`, `approved_buyer_claims_after_settle`.

Note unit test: `negative_amounts_are_rejected`. Review found the first draft accepted negative amounts, which would let a registered holder pull notes out of the pool. Fixed and covered by this test.

## Auth

The `settle` tests run with real auth. Only the caller's own signature on `settle` is mocked. The escrow authorizes the pool's token pull itself through `authorize_as_current_contract`.

## Findings

- **The issuer must authorize the pool contract.** With auth required, the Blend pool cannot receive GATED until the issuer calls `set_authorized(pool, true)`: SAC error 11, "balance is deauthorized". So listing the raw asset (variant A) needs one issuer action for the pool, and one for each per-loan escrow.
- **Delivery to the buyer is separate from `settle`.** A revoked buyer cannot block repayment. The collateral waits in the escrow until `claim` succeeds.

## How to run

The Windows MSVC linker is not installed on the build machine, so tests run in WSL:

```bash
CARGO_TARGET_DIR=$HOME/perihelion-target cargo test -p gates
stellar contract build --package loan-escrow   # stellar-cli 30.0.1
```

The suite takes about 90 seconds, because every Blend call runs in the wasm VM.
