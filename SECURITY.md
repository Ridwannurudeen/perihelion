# Security

This document covers the Soroban contracts in `contracts/` on branch `lane/docs` (based on `fix/core-holes` at `03417d2`). Tests run against Blend v2's unmodified wasm pinned in `blend-wasm/`. Testnet evidence is limited to the recorded transactions in `docs/testnet/gate-a.md`, `docs/testnet/gate-f.md`, `scripts/testnet/gate_a.txs` and `scripts/testnet/gate_f.txs`.

Two internal security reviews ran on 2026-12-19. No external audit has been done. This file is a point-in-time record; update the status column as fixes land.

## How the reviews were run

- **Review 1** ran four finder lenses (fix correctness, regressions, test validity, Blend config) plus a completeness critic against the branch after the first round of fixes. Its adversarial verification step failed to start (`WorktreeIsolationError`), so every Review 1 finding is recorded as **unverified**. Several were later confirmed in Review 2.
- **Review 2** ran finder and adversarial-verifier agents on `fix/core-holes` at `03417d2`, reproducing findings on the pinned `blend-wasm/pool.wasm`. Confirmations below are verifier verdicts from that run. A second test-validity pass produced findings with no verdict in the run journal; those rows say **unverified**.

Severity is the finder's rating unless noted. Status values are `fixed` (fix commit on `fix/core-holes`), `in progress` (round 5a, 5b or 6, or the ops lane; not claimed fixed) and `accepted limit`.

## Threat model

| Actor | Can do | Must never be able to do |
|---|---|---|
| **Borrower** | Authorize `open` and `repay`; call `settle` at any time; deposit GATED and borrow up to the reserve. | Open for more than the reserve (`ReserveBelowLoan`); repay less than the Blend debt (`repay_below_debt_fails_cleanly`); take the buyer's reserve; take GATED that backs orphaned NOTE (`gated_excess`). |
| **Buyer** | Fund one loan's reserve; `cancel` while `Funded`; `claim` after `Settled`. | Claim before settlement (`WrongState`); cancel an `Open` loan (`WrongState`); fund two loans with one reserve (`second_loan_needs_its_own_reserve`); block settlement by being revoked on GATED (`revoked_buyer_cannot_block_settlement`). |
| **Issuer** | Set GATED flags (auth required, revocable, clawback); authorize or deauthorize the cover, an escrow or a holder; claw back GATED from an escrow or the cover; authorize a redeemer on GATED. | Move a loan's USDC or change its terms. Without issuer authorization on GATED, GATED must not reach an unapproved holder or the pool (`outsider_fill_cannot_take_note_or_gated`, `unauthorized_outsider_cannot_register_or_withdraw_note`). Issuer deauthorization currently can block settlement of loans with orphaned NOTE; fix in progress (round 5a). |
| **Outsider / liquidator** | Fill a Blend liquidation auction and hold the resulting NOTE position and debt. After issuer authorization on GATED and `register_redeemer`, withdraw NOTE and call `redeem(holder, amount)` for its own NOTE. | Withdraw NOTE while unregistered (`NoteError::NotAllowed`, `outsider_fill_cannot_take_note_or_gated`); take GATED directly; redeem more than the pro-rata payout; drain another loan's backing (open-loan pooling gap in progress, round 5a). |
| **Stranger** | Call `settle` only after maturity or while an auction is live; call `redeem` for its own NOTE; read views. | Force a healthy loan to exit (`stranger_cannot_force_healthy_exit`; direct-collateral `stranger_cannot_force_a_healthy_loan_to_exit`); settle before maturity without an auction (`NotSettleable`); register as a redeemer without GATED authorization (`NotAuthorized`); lock settlement with foreign NOTE (`foreign_note_cannot_lock_settlement`). Auth tests for `redeem` and governor entry points are pending (5a/5b). |
| **Pool admin / governor owner** | Today the Blend pool admin is `pool-governor`. Its owner can call `accept_admin`, `queue_set_reserve`, `cancel_set_reserve`, `update_pool`, `set_status` (active only) and `set_emissions_config`. | Make NOTE borrowable (`governor_rejects_borrowable_note_reserve`); hand the admin role away (`governor_cannot_transfer_admin`); apply a pre-handover queued NOTE update (`pre_handover_queued_note_update_is_neutralised`). It can still force-liquidate or grow debt through reserve fields it does not yet restrict; fix in progress (round 5b). |
| **Blend backstop LPs** | Supply or queue withdrawal of backstop LP shares; affect the pool's backstop threshold. | Move escrow or buyer assets outside Blend's pool rules. They are a liveness dependency: if the threshold falls below 100% or queued withdrawals reach 50%, anyone can move the pool on-ice, which currently blocks `repay` and `settle` for loans with a live auction. Escrow-side fix in progress (round 6). |

## Invariants and the tests that pin them

Unless another file is named, tests are in `gates/src/attacks.rs`.

1. **In the covered flow, GATED stays in the per-loan escrow and never reaches an unapproved holder or the pool.** `outsider_fill_cannot_take_note_or_gated`, `unauthorized_outsider_cannot_register_or_withdraw_note`, `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`).
2. **NOTE moves only between the pool and registered holders.** `outsider_fill_cannot_take_note_or_gated`, `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`).
3. **NOTE is minted only against GATED held by a registered escrow, and zero or negative amounts are rejected.** `note_without_gated_cannot_be_minted`, `negative_amounts_are_rejected` (`contracts/note`), `clawback_on_one_loan_is_isolated` (mint refused after clawback).
4. **NOTE cannot be borrowed.** `note_cannot_be_borrowed`, `note_unborrowable_with_zero_l_factor_alone`, `dust_note_borrow_fails`; the control `note_borrow_succeeds_when_lfactor_nonzero_control` shows the same borrow succeeds when `l_factor` is nonzero. Loan guards: `open_rejects_borrowable_note_reserve`, `open_loan_rejects_borrowable_note_reserve`.
5. **The pool admin is the governor, cannot hand the role away, and cannot make NOTE borrowable.** `governor_rejects_borrowable_note_reserve`, `governor_cannot_transfer_admin`, `open_loan_requires_governor_admin`, `pre_handover_queued_note_update_is_neutralised`, `note_reserve_change_cannot_block_live_loans`; unit tests `rejects_borrowable_note_reserve`, `accept_admin_cancels_note_queue_and_keeps_other_assets`, `only_active_status_and_owner_auth` (`contracts/pool-governor`). This does not yet cover other reserve fields (in progress, round 5b).
6. **A reserve backs one loan only, and a funded escrow can be canceled by the buyer and never opened later.** `second_loan_needs_its_own_reserve`, `buyer_can_cancel_funded_escrow`; direct-collateral `reserve_covers_one_loan_only` (`gates/src/gate_cd.rs`).
7. **A covered loan exits in one call (`repay` or `settle`), including with a live auction, after a full liquidation fill or with zero debt left.** `open_then_settle_with_live_auction_buyer_claims_gated`, `repay_clears_live_auction_and_returns_gated`, `open_then_borrower_repays_gets_gated_back_buyer_gets_reserve` (`gates/src/covered.rs`), `full_liquidation_fill_still_settles`, `zero_debt_with_collateral_still_settles`; direct-collateral `covered_exit_no_auction_is_one_call`, `covered_exit_with_open_auction_is_one_call` (`gates/src/gate_cd.rs`).
8. **A stranger cannot force a healthy loan to exit.** `stranger_cannot_force_healthy_exit`; direct-collateral `stranger_cannot_force_a_healthy_loan_to_exit` (`gates/src/gate_cd.rs`).
9. **A revoked buyer cannot block settlement; delivery is separate and a failed GATED transfer emits `gated_held`.** `revoked_buyer_cannot_block_settlement`; direct-collateral `revoked_buyer_repay_succeeds_and_new_auction_fails` (`gates/src/gate_cd.rs`).
10. **A clawback on one loan does not touch other borrowers or buyers; orphaned-NOTE holders share losses pro rata from one settled-loan pool.** `clawback_on_one_loan_is_isolated`, `orphaned_note_redeems_from_shared_pool`, `clawback_loss_is_shared_pro_rata`. Open-loan pooling and cover clawback pricing are in progress (round 5a).
11. **Redeem cannot take an Open loan's own backing, and rounding never overpays.** `redeem_cannot_drain_unsettled_backing`, `rounding_never_overpays`. This does not close the cross-loan open-orphan gap (row F3 below).
12. **Foreign NOTE sent into an escrow cannot lock that loan's repayment or settlement.** `foreign_note_cannot_lock_settlement`. Test strength is being extended (round 5a).
13. **Repay and settle accounting is exact.** `repay_below_debt_fails_cleanly`, `repay_max_amount_absorbs_accrued_interest`, `settle_with_topup_covers_accrued_interest`, `settle_with_topup_too_low_fails_cleanly` (`gates/src/covered.rs`).
14. **Title mode: only the desk can call the escrow, `probe` changes nothing, `pull` runs once, and inputs are validated.** `only_desk_can_call`, `probe_reverts_with_probe_ok_and_changes_nothing`, `pull_only_happens_once`, `unauthorized_contract_can_be_spender`, `negative_pay_is_rejected`, `constructor_rejects_negative_shares`, `constructor_rejects_zero_shares` (`contracts/title-escrow`).
15. **Title mode: fault attribution has one verdict per cause, and everything else stays inconclusive.** `delivered`, `borrower_deauthorized_is_borrower_side`, `underwriter_frozen_is_underwriter_side`, `shares_moved_is_underwriter_side`, `allowance_revoked_is_underwriter_side`, `retry_after_delivery_is_inconclusive`, `host_error_is_inconclusive`, `non_allowlisted_code_is_inconclusive`, `probe_fallthrough_is_inconclusive`, `unregistered_escrow_is_rejected`, `non_sac_asset_is_rejected`, `issuer_cannot_be_underwriter`, `open_escrow_needs_admin_and_records_escrow`, `only_admin_can_deliver` (`contracts/title-desk`); escrow-side probes `allowance_expired_is_underwriter_side`, `clawback_at_underwriter_is_underwriter_side` (`contracts/title-escrow`).

## Findings

The status column is the only place that should change as rounds 5a, 5b and 6 land. "Pending" tests do not exist on this branch; their names come from the fix briefs.

| ID | Finding | Severity | How found | Status | Fix commit | Test that pins the fix |
|---|---|---|---|---|---|---|
| F1 | A fully liquidated loan could never settle: `repay` and `settle` always sent `REPAY` and `WITHDRAW_COLLATERAL`, which Blend rejects on an empty or zero-debt position (`#1219`). | critical | Review 1, unverified (multiple lenses and critic) | **fixed** | `37ffa37` | `full_liquidation_fill_still_settles`, `zero_debt_with_collateral_still_settles` |
| F2 | The GATED behind NOTE won in a full liquidation fill was permanently locked once settlement could not complete and `release_to` required `Settled`. | high | Review 1, unverified | **fixed** | `37ffa37`, `d185e21` | `full_liquidation_fill_still_settles`, `orphaned_note_redeems_from_shared_pool` |
| F3 | NOTE from a still-Open loan redeems against settled loans' pooled backing, so a clawback loss lands on whoever redeems last instead of pro rata. | high | Review 1, unverified; Review 2, confirmed | **in progress** (round 5a) | partial: `d185e21` (shared pool); open-orphan sync not built | Pending: planned `open_loan_orphans_join_pool_before_settlement`, `sync_orphans_is_idempotent`, `sync_orphans_after_partial_fill` |
| F4 | Redeem prices from the stored `pooled_gated` counter, so a clawback of the cover's pooled GATED is first-come rather than pro rata. | high | Review 2, confirmed | **in progress** (round 5a) | — | Pending: planned `cover_clawback_loss_is_shared_pro_rata` |
| F5 | Settlement with orphaned NOTE reverts when the escrow is deauthorized on GATED; the loan stays Open and the buyer's reserve is locked. | medium | Review 2, confirmed | **in progress** (round 5a) | — | Pending: planned `settle_succeeds_with_escrow_deauthorized`; current `pool_orphans_rejects_unauthorized_cover` asserts the failure |
| F6 | One deauthorization of the cover on GATED blocks settlement for every loan holding orphaned NOTE. | medium | Review 2, confirmed | **in progress** (round 5a) | — | Pending: planned `settle_succeeds_with_cover_deauthorized` |
| F7 | A Funded escrow had no exit, and the `NoteBorrowable` guard ran in `open` after `cover.open_loan` had already moved the buyer's reserve. | medium | Review 1, unverified | **fixed** | `2a348bb` (guard first in `18a7abb`, `0c4893a`) | `open_loan_rejects_borrowable_note_reserve`, `buyer_can_cancel_funded_escrow`, `open_rejects_borrowable_note_reserve` |
| F8 | The NOTE borrow guard ran only at `open`; a pool admin could later make NOTE borrowable on live loans and block every exit. | low | Review 1, unverified; Review 2 governor lens confirmed the broader admin surface | **fixed** for NOTE `l_factor` and admin handover | `03417d2` | `governor_rejects_borrowable_note_reserve`, `pre_handover_queued_note_update_is_neutralised`, `open_loan_requires_governor_admin`; governor unit tests |
| F9 | Governor owner can still force-liquidate or bury live loans through reserve fields the governor ignores (NOTE `c_factor`, cash `l_factor`/rates); the pool-fields part of the finding was refuted. | high (finder); verifier rated medium | Review 2, confirmed | **in progress** (round 5b) | — | Pending: planned governor-attack tests in `gates/src/governor_attacks.rs`; current `note_reserve_change_cannot_block_live_loans` waits out no timelock |
| F10 | `accept_admin` misses a NOTE update applied before the handover; Blend forbids restoring `l_factor` 0, so the market cannot open loans again. | low | Review 2, confirmed | **in progress** (round 5b) | — | Pending; current `pre_handover_queued_note_update_is_neutralised` covers only a still-queued update |
| F11 | Cover does not verify that its governor guards the cover's own NOTE. | low | Review 2, confirmed | **in progress** (round 5b) | — | Pending: planned `open_loan_rejects_governor_for_other_note` |
| F12 | Permissionless on-ice/frozen pool status blocks `repay` and `settle` for any loan with a live liquidation auction. | high (finder); verifier rated medium | Review 2, confirmed | **in progress** (round 6) | — | Pending (escrow fix; governor status findings due with 5b) |
| F13 | Testnet `gate_a.sh` covered stages cannot produce a working market (no NOTE reserve or oracle price, cover has no salt, `activate` uses the old admin after handover and breaks on-ice recovery). | medium | Review 2, confirmed | **in progress** (ops lane) | — | Pending: testnet script stages and recorded txs |
| F14 | No test pins `pool_orphans` escrow auth or its cap; deleting `require_auth` leaves the suite green. | medium | Review 2, unverified | **in progress** (round 5a) | — | Pending: stranger and empty-auth tests |
| F15 | No test checks that `cover.redeem` and the governor's other entry points reject a stranger. | low | Review 2, unverified | **in progress** (rounds 5a/5b) | — | Pending: auth tests for `redeem` and every governor entry point |
| F16 | `foreign_note_cannot_lock_settlement` cannot tell the required delta burn from the forbidden `min(balance, outstanding)` burn. | low | Review 2, unverified | **in progress** (round 5a) | — | Pending: extended test with victim orphans and a pool rate below 1 |
| F17 | NOTE-borrow tests asserted only `is_err()` and could not tell `max_util` from `l_factor`; `note_cannot_be_borrowed` was stopped by `max_util`. | low | Review 1, unverified | **fixed** | `c7e2dd2` (guard tightened in `0c4893a`) | `note_cannot_be_borrowed`, `note_unborrowable_with_zero_l_factor_alone`, `dust_note_borrow_fails`, `note_borrow_succeeds_when_lfactor_nonzero_control` |
| F18 | Checkouts sharing `CARGO_TARGET_DIR` share one gates test binary, so `cargo test` can run another checkout's code. | low | Review 1, unverified | **accepted limit** | — | Development process only; `AGENTS.md` requires one `cargo test` at a time against a shared target directory |
| F19 | A clawback loss reduces the redemption rate for every orphaned-NOTE holder in the market, not only holders from the clawed loan. | design choice | Owner-approved design (Review 2 context) | **accepted limit** | — | Deliberate: one fungible NOTE cannot be traced to a loan. Borrowers and buyers stay isolated (`clawback_on_one_loan_is_isolated`); orphaned holders share pro rata (`clawback_loss_is_shared_pro_rata`, `orphaned_note_redeems_from_shared_pool`) |

## Known limits and trust assumptions

### Issuer powers

The issuer controls GATED: auth required, revocable and clawback. It must authorize the cover once on GATED, authorize each loan escrow on GATED so the borrower's GATED can enter, and authorize a liquidation filler on GATED before the cover can register it as a redeemer. `open_loan` fails with `NotAuthorized` if the cover is not authorized (`open_loan_rejects_unauthorized_cover`); `pool_orphans` fails the same way if the cover loses authorization (`pool_orphans_rejects_unauthorized_cover`, current behavior being changed in round 5a).

- **Clawback.** The issuer can claw back GATED from an escrow before liquidation or from the cover's redemption pool. A clawback on one loan does not touch other borrowers or buyers, but orphaned-NOTE holders share the shortfall pro rata (see F19). A clawed-back buyer receives no GATED and still receives any cash left after the debt (`clawback_on_one_loan_is_isolated`).
- **Revocation.** The issuer can revoke the buyer on GATED. The GATED transfer in `claim` then fails, the escrow emits `gated_held`, and the GATED stays locked in the escrow until the issuer re-authorizes the buyer. Cash is still delivered; there is no alternate payout address (`revoked_buyer_cannot_block_settlement`).
- **Deauthorization.** The issuer can deauthorize the cover or an escrow. Today that can block settlement for loans with orphaned NOTE; the fix is in progress (F5, F6).

### Governor owner powers after hardening (pending, round 5b)

The code on this branch gives the governor owner `accept_admin`, `queue_set_reserve`, `cancel_set_reserve`, `update_pool`, `set_status` (status 0 only) and `set_emissions_config`. There is no `propose_admin`. `queue_set_reserve` rejects a NOTE config with `l_factor != 0`.

Round 5b is still being built and is **not** on this branch. Its brief requires the governor to learn the cash asset, refuse reserve changes that can lower a live position's health or raise its debt (NOTE `c_factor`/`l_factor`, cash `l_factor`, `util`, interest rates, `max_util`), restrict `update_pool` changes, check `min_collateral`, freeze or restrict `set_emissions_config`, revert `accept_admin` unless NOTE is listed with `l_factor == 0` or unlisted, cancel pending updates for every reserve, expose `note()` and `cash()` getters, and have the cover check those getters. Until that lands, F9, F10 and F11 remain open.

### Blend pool status and backstop dependence

The market runs on an unmodified Blend v2 pool. Pool liveness depends on the Blend backstop staying above its threshold and on queued backstop withdrawals staying below 50%. If the threshold falls below 100% or queued withdrawals reach 50%, anyone can call `update_status` and move the pool to on-ice (status 3). Review 2 confirmed that on-ice and frozen statuses currently make `repay` and `settle` fail for loans with a live liquidation auction; the escrow-side fix is in progress (F12).

When a liquidation fill clears the escrow's debt and collateral, Blend moves unpaid debt to the backstop. `full_liquidation_fill_still_settles` asserts that the backstop carries a positive liability after a full fill. The backstop is therefore the loss bearer for bad debt; Tidelock does not insure it.

On the recorded testnet pool, the backstop stood at 113.9% of its threshold at activation (`docs/testnet/gate-a.md`). That figure moves with the comet price and other testnet activity.

### Testnet backstop funded through Blend's faucet in a way Blend does not intend

The gate (a) backstop was funded through Blend's testnet faucet endpoint, which is meant for the Blend UI at `testnet.blend.capital` and allows one claim per account. The run called it from the command line from 25 throwaway accounts (`tidelock-f1` to `tidelock-f25`) plus one manual claim on the whale account, then pooled the assets and deposited them as backstop LP shares: 26 claims in total. The assets are testnet tokens with no value, but this is not how Blend intends the faucet to be used; `docs/testnet/gate-a.md` states the full route. For future funding, ask Blend's team for a testnet grant. The backstop LP has no withdrawal queued; withdrawing needs Blend's 17-day queue (`Q4W_LOCK_TIME`).

### Title-mode requirements no code enforces yet

- **`balance(U) >= N` is not proof of deliverable shares.** An open SDEX sell offer locks the underwriter's shares without lowering the Stellar Asset Contract balance. In gate (f) case 1, pull and probe both failed with SAC error `#10` while the balance still read `N` (tx `b564e7d9...`, verdict `UnderwriterSide`). The loan flow must check for SDEX liabilities before relying on title mode.
- **The underwriter must not be the asset's issuer.** `title-desk.open_escrow` rejects the issuer as underwriter on this branch (`issuer_cannot_be_underwriter`), but `title-escrow` itself has no such check. The recorded testnet gate (f) run was on an earlier tree; its case 4 (`U = issuer`) returned `Delivered` because the pull minted new supply (tx `d5e56482...`). `docs/testnet/gate-f.md` still lists this as an open loan-flow requirement.
- **Desk trust.** The desk admin is trusted to open escrows and to call `deliver`. `title-escrow.pay` exists but no loan flow uses it yet.
- **Simulation headroom.** A production desk needs the margin described in `docs/testnet/gate-f.md`: a flat 4,096 write bytes and 1,000,000 stroops of resource fee on every `deliver`, because simulation under-counts write bytes for failed deliveries.

## How to report a vulnerability

Do not open a public issue for an unfixed vulnerability. Send a private report to:

`CONTACT: to be filled by owner`

Include the affected contract and commit hash, the steps or test that reproduces the issue, and whether funds are at risk. This contact line is a placeholder for the repository owner to fill in.
