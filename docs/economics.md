# Buyer economics

This document describes who pays what, and who receives what, in the covered-loan flow. Every formula is taken from the contracts on this branch; where the code does not define a number, that is stated instead of estimated. Test names refer to `gates/src/attacks.rs` unless another file is named.

## Who the buyer is

The buyer is the party that reserves USDC for one loan. In `contracts/covered-escrow/src/lib.rs`:

- `cover.open_loan(borrower, buyer, reserve, maturity)` requires the buyer's and the borrower's authorization and rejects `buyer == borrower` (`CoverError::InvalidParties`) and `reserve <= 0` (`CoverError::InvalidReserve`).
- The escrow's constructor transfers `reserve` USDC from the buyer into the escrow.
- Only the buyer can call `claim` and `cancel`.
- The reserve cannot back a second loan: a second escrow pulls its own reserve from the buyer (`second_loan_needs_its_own_reserve`).

The buyer is not a Blend depositor. The reserve sits in the escrow and is never supplied to the pool. Blend interest accrues on the borrower's USDC debt and goes to the pool's USDC suppliers, not to the buyer. The buyer's only economic upside is the GATED it receives when a loan is settled instead of repaid.

## What the reserve covers

In `covered-escrow`:

- `open(collateral_amount, borrow_amount)` requires `borrow_amount <= reserve`; otherwise it fails with `EscrowError::ReserveBelowLoan`. So the reserve is always at least the principal borrowed.
- In `settle(caller, max_topup)`, the escrow first reads its USDC debt from Blend: `debt = ceil(d_tokens * d_rate / 1_000_000_000_000)`. It computes `shortfall = debt - escrow_cash` when that is positive. If `shortfall > max_topup` the call fails with `EscrowError::TopupTooLow`. Otherwise the caller transfers `shortfall` USDC to the escrow and the pool is repaid `debt`.
- So the reserve covers the Blend debt (principal plus accrued interest) up to the reserve. Any shortfall above the reserve is paid by whoever calls `settle` (the borrower, or a stranger after maturity or while an auction is live), capped by the caller's `max_topup`. The buyer is never asked for more.
- Any reserve not used to repay debt stays in the escrow, and the buyer receives it from `claim`.
- In `repay(max_amount)`, the reserve is not touched. The borrower pays the debt, and the escrow returns the full reserve to the buyer.

The tests `settle_with_topup_covers_accrued_interest` and `settle_with_topup_too_low_fails_cleanly` show the shortfall path: they post 2,000 GATED and borrow the full 1,000 USDC reserve; after 10,000 blocks the debt exceeds the 1,000 USDC reserve, so settling requires a top-up equal to the shortfall, and a `max_topup` one stroop below it fails with `TopupTooLow` leaving the loan `Open`.

## What the buyer earns and risks

### Earnings

- **Repay:** the buyer gets exactly the reserve back and no GATED. Net earnings are zero. `open_then_borrower_repays_gets_gated_back_buyer_gets_reserve` asserts the buyer's USDC balance returns to the full reserve and the borrower receives the GATED.
- **Settle:** the buyer gives up the part of the reserve used to repay the Blend debt and receives the GATED not backing orphaned NOTE (plus any unused reserve). Let `d` be the Blend debt at settlement, `R` the reserve, `C` the GATED posted, and `s` the NOTE seized by liquidation fillers (orphaned NOTE; `s = 0` if there was no fill). Then:
  - USDC left for the buyer: `max(0, R - d)` (the escrow's cash after the pool pulls `d`, assuming no other transfers into the escrow).
  - Buyer's net USDC cost: `R - max(0, R - d) = min(d, R)`.
  - GATED for the buyer: `C - min(C, s)` (in the normal case without a clawback, `C - s`).
  - So the buyer effectively buys the GATED for `min(d, R)` USDC. With `C = 1000`, `d = 850`, `R = 1000`, `s = 0`, the buyer spends 850 USDC and receives 1,000 GATED. At the oracle mark of 0.90 that GATED is worth 900 USDC, an arithmetic margin of 50 USDC before interest and with no fee. This is a worked illustration, not a guaranteed return; the value depends on the price of GATED at claim time.
- No fee flows to any contract in the repo: there is no fee, spread, origination fee, or performance fee parameter in `cover`, `covered-escrow`, `note`, `pool-governor`, `title-desk` or `title-escrow`.

### Risks

- **Borrower default or settlement.** If the borrower does not repay and the loan is settled, the buyer's reserve is spent on the debt and the buyer holds GATED. If GATED is worth less than the debt paid, the buyer loses the difference.
- **Liquidation.** An outsider who fills a liquidation auction takes `s` NOTE and a matching USDC debt. The buyer gets only `C - s` GATED. The `s` GATED that back the orphaned NOTE go to the cover's shared redemption pool for the orphaned-NOTE holder. The buyer still receives `max(0, R - d)` USDC on settlement (or the full reserve on repayment).
- **Clawback.** The issuer can claw back GATED from the escrow. If that happens before the buyer's `claim`, the buyer receives no GATED but still receives `max(0, R - d)` USDC (`clawback_on_one_loan_is_isolated`: loan A's buyer gets `RESERVE - debt_a` USDC and 0 GATED; loans B and C are untouched).
- **Revoked buyer.** If the issuer revokes the buyer before `claim`, the GATED transfer fails, the GATED stays in the escrow, and the escrow emits a `gated_held` event with the buyer and amount. The buyer still receives any leftover USDC (`revoked_buyer_cannot_block_settlement`). The code has no path that sends the GATED to another address; the buyer can call `claim` again only if the issuer re-authorizes it. Until then the GATED is locked in the escrow.
- **Unsettleable shortfall.** After `open`, the buyer has no unilateral exit: `cancel` works only in `Funded` (`buyer_can_cancel_funded_escrow`). If `d > R` and nobody repays or calls `settle` with `max_topup >= d - R`, the loan stays `Open` and the buyer's reserve stays in the escrow. The buyer can call `settle` only on the same terms as any stranger (after maturity or while an auction is live), and would have to pay the shortfall itself.
- **Foreign NOTE.** NOTE sent into the escrow by a liquidation winner does not block `repay` or `settle` and does not change the buyer's payout: `repay` and `settle` burn only the NOTE withdrawn during that call (`foreign_note_cannot_lock_settlement`).

## Exits: who pays and who gets what

### 1. Repay (borrower, any time while `Open`)

`escrow.repay(max_amount)` requires the borrower's auth and `max_amount >= debt` (`MaxBelowDebt`, `repay_below_debt_fails_cleanly`).

| Party | Pays | Receives |
|---|---|---|
| Borrower | `max_amount` USDC (the excess above `debt` is refunded to the borrower) | GATED above orphaned NOTE backing: `C - min(C, s)`; with no fill, all `C` |
| Buyer | nothing | the full reserve `R` in USDC |
| Pool | — | `debt` USDC; NOTE collateral returned and burned |
| Orphaned-NOTE holder | — | keeps the claim on the `min(C, s)` GATED moved to the cover's shared pool |

Steps in code: borrower transfers `max_amount` USDC to the escrow; the pool is asked to `Repay` (if debt > 0), `DeleteLiquidationAuction` (if an auction is live), and `WithdrawCollateral` (if NOTE collateral remains). The escrow burns the NOTE it withdrew, calls `pool_orphans` to move `min(GATED held, outstanding)` to the cover, refunds `escrow cash - R` to the borrower, transfers `R` to the buyer, and transfers the remaining GATED to the borrower. Tests: `open_then_borrower_repays_gets_gated_back_buyer_gets_reserve`, `repay_clears_live_auction_and_returns_gated`, `repay_max_amount_absorbs_accrued_interest`, and `repay_and_claim` in the full-liquidation tests.

A repay of a loan whose debt was fully cleared by liquidation works the same way: `max_amount >= 0` passes, no Pool `Repay` request is sent, and the borrower's transferred USDC is refunded in full (`full_liquidation_fill_still_settles`).

### 2. Settle by the borrower (any time while `Open`)

`escrow.settle(borrower, max_topup)` is allowed at any time when the caller is the borrower, before maturity and without an auction.

| Party | Pays | Receives |
|---|---|---|
| Borrower | up to `max(0, d - R)` USDC as a top-up (none if `d <= R`) | keeps the USDC borrowed in `open` less any top-up; no GATED and no refund of the reserve |
| Buyer | nothing at settlement | on `claim`: `max(0, R - d)` USDC and the GATED `C - min(C, s)` |
| Pool | — | `d` USDC; NOTE collateral returned and burned |
| Orphaned-NOTE holder | — | claim on `min(C, s)` GATED in the shared pool |

The borrower receives nothing from the escrow at settlement; every remaining asset waits for the buyer's `claim`. Test: `settle_with_topup_covers_accrued_interest` (the borrower's balance falls by the shortfall, the escrow cash ends at zero, and the GATED stays in the escrow).

### 3. Settle by a stranger after maturity or while an auction is live

Same code path and same money movements as borrower settle. A caller who is not the borrower fails with `NotSettleable` while the loan is healthy and before maturity (`stranger_cannot_force_healthy_exit`). After maturity or while a liquidation auction is live (tested after maturity in `full_liquidation_fill_still_settles` and `zero_debt_with_collateral_still_settles`, and during a live auction in `open_then_settle_with_live_auction_buyer_claims_gated`), anyone may call.

| Party | Pays | Receives |
|---|---|---|
| Stranger caller | `max(0, d - R)` USDC only when the reserve is short (nothing otherwise) | nothing from any contract path |
| Borrower | the shortfall, if the stranger does not pay it | nothing |
| Buyer | nothing | on `claim`: `max(0, R - d)` USDC and `C - min(C, s)` GATED |

The code defines no fee or reimbursement for calling `settle`. A stranger who tops up a shortfall has no on-chain claim on the GATED or on any repayment.

### 4. Liquidation (partial and full)

When Blend marks the position unhealthy (`set_note_price(0_9000000)` followed by `start_note_liquidation` in the tests), a liquidation auction opens. Once the auction is live, the borrower or anyone may `settle`; alternatively, after the auction delay (300 blocks in the tests), a filler can call Blend's `FillUserLiquidation` via `pool.submit`. From the tests:

- The filler is not authorized on GATED and not registered with NOTE, so it cannot withdraw the seized NOTE (`outsider_fill_cannot_take_note_or_gated`, `unauthorized_outsider_cannot_register_or_withdraw_note`).
- The fill gives the filler part or all of the NOTE collateral and a matching part of the loan's USDC debt (`outsider_debt > 0`, asserted in `orphaned_note_redeems_from_shared_pool`; the tests do not pin the exact split). The filler repays that USDC debt in full before withdrawing the NOTE (`liquidator_withdraws_note`).
- The seized NOTE counts as the escrow's outstanding NOTE at the cover until the loan settles. On settlement, the escrow moves `min(GATED held, outstanding)` GATED to the cover and `pool_orphans` adds the escrow's outstanding NOTE to `pooled_notes` and the moved GATED to `pooled_gated`.
- To redeem, the issuer must authorize the filler on GATED, the cover must register it with `register_redeemer`, the filler withdraws the NOTE from the pool, and calls `redeem(holder, amount)`: `payout = floor(amount * pooled_gated / pooled_notes)`, and both pool totals decrease by `amount` and `payout`.

**Partial fill** (50% fill at 0.90 after 300 blocks in `outsider_fill_cannot_take_note_or_gated`). Let `s` be the NOTE seized (tested as `s > 0`; `s = C - withdrawn NOTE burned`) and `d` the escrow's remaining USDC debt after the fill (850 minus the debt the filler took on, plus any accrued interest). If no clawback occurs:

| Party | Pays | Receives |
|---|---|---|
| Filler | its assumed USDC debt to Blend | `s` GATED after redeeming its `s` NOTE (1:1 without clawback) |
| Buyer | nothing | on `claim`: `max(0, R - d)` USDC and `C - s` GATED |
| Borrower | `d` on repay, or `max(0, d - R)` shortfall on settle | on repay, `C - s` GATED; on settle, nothing |
| Shared pool | — | temporarily holds `s` GATED until the filler redeems `s` NOTE |

The tests do not define `s` for a given fill; Blend's auction math sets it. `outsider_fill_cannot_take_note_or_gated` asserts `s > 0`, `pooled_notes == s`, `pooled_gated == s`, and the buyer's GATED is `C - s`.

**Full fill** (100% fill at 0.90 after 300 blocks in `full_liquidation_fill_still_settles`). The escrow's Blend position ends with no liabilities and no collateral, and Blend moves unpaid debt to the backstop (asserted `backstop_debt > 0`). So `s = 1000`, `d = 0`:

| Party | Pays | Receives |
|---|---|---|
| Filler | its assumed USDC debt to Blend | 1,000 GATED after redeeming 1,000 NOTE (no clawback) |
| Buyer | nothing | on `claim`: 1,000 USDC (full reserve) and 0 GATED |
| Borrower | nothing on settle; on repay, the transferred `max_amount` is refunded in full | keeps the 850 USDC borrowed; 0 GATED from the loan |
| Backstop | — | carries the unpaid debt Blend moved to it |

A 100% fill at 0.85 after 150 blocks clears the escrow's debt but leaves some collateral in the escrow (`zero_debt_with_collateral_still_settles`); the split there is again set by Blend.

### 5. Clawback

Clawback is an issuer action on the GATED Stellar Asset Contract, not a Tidelock entry point. It can hit an open escrow before liquidation, or reduce the GATED that a settled loan has to move into the shared pool.

**Before any liquidation** (`clawback_on_one_loan_is_isolated`): the issuer claws back loan A's 1,000 GATED. The escrow holds 0 GATED while its outstanding NOTE is still 1,000, and the cover refuses to mint more NOTE for it (`InsufficientBacking`). On settlement the buyer's reserve pays the debt; the buyer receives `R - debt_a` USDC and 0 GATED. Loans B and C settle and repay normally.

**After liquidation, shared pro rata** (`clawback_loss_is_shared_pro_rata`): two loans each posted 1,000 GATED, each fully filled (1,000 NOTE seized per loan), and the issuer claws back 1,000 GATED from loan A before settlement. Both settle:

- `pooled_notes = 2,000`, `pooled_gated = 1,000`.
- Each filler holds 1,000 NOTE and redeems `floor(1,000 * 1,000 / 2,000) = 500` GATED.
- Each filler loses 500 GATED against the 1,000 its NOTE was minted for; the loss from loan A is shared equally because both loans' orphaned NOTE entered one pool.

**Rounding** (`rounding_never_overpays`): with 1 stroop clawed back from a full fill, `pooled_notes = 1,000 GATED` and `pooled_gated = 1,000 GATED - 1 stroop`. Every redeem pays `floor(amount * pooled_gated / pooled_notes)`. After 100 redemptions of 1,000,000 stroops, the remaining pool still equals the exact arithmetic remainder; the final redemption of all remaining NOTE empties `pooled_gated`, and the total paid never exceeds what the pool held. The dust stays in the pool until the last NOTE is redeemed.

**Failed transfer** (`orphaned_note_redeems_from_shared_pool`): if the holder's GATED authorization is revoked, the GATED transfer reverts, the whole `redeem` reverts, the holder keeps its NOTE, and the pool totals are unchanged.

**Who bears the loss:** orphaned-NOTE holders, pro rata through the single market-wide pool. Other loans' borrowers and buyers are not affected by a clawback on another loan; the buyer of the clawed loan loses the GATED but keeps `max(0, R - d)` USDC.

### 6. Cancel

`escrow.cancel()` works only in `Funded` (before `open`) and only for the buyer (`buyer_can_cancel_funded_escrow`).

| Party | Pays | Receives |
|---|---|---|
| Buyer | nothing | the full reserve `R` in USDC |
| Borrower | nothing | — (its GATED never moved) |

The status becomes `Settled`, so a later `open` fails with `WrongState` and `claim` fails with `NothingToClaim`. `cancel` on an `Open` loan fails with `WrongState`. There is no fee and no interest because no loan was opened.

## Worked example with the test numbers

Setup used by the main attack and covered-loan tests: `C = 1,000 GATED`, loan `= 850 USDC`, `R = 1,000 USDC`; the NOTE price is moved to `0.90` (`set_note_price(0_9000000)`). `d` is Blend's reported USDC debt (`ceil(d_tokens * d_rate / 1e12)`). At a constant `d_rate`, `d = 850` before interest accrues; the tests assert only that `d` rises above the reserve after 10,000 blocks (in the full-borrow top-up tests), not a fixed figure.

**Open:** buyer `-1,000 USDC`; escrow `+1,000 USDC`. Borrower `-1,000 GATED`; escrow `+1,000 GATED`. Cover mints `1,000 NOTE` to the escrow; the escrow supplies `1,000 NOTE` to Blend; Blend sends `850 USDC` to the borrower.

| Exit | Buyer pays | Buyer receives | Buyer net | Borrower | Orphaned-NOTE holder |
|---|---|---|---|---|---|
| **Repay**, no fill, `d = 850` | 0 | 1,000 USDC | 0 USDC, 0 GATED | pays 850 (refunded if more sent), gets 1,000 GATED | — |
| **Repay**, after interest, `d > 850` | 0 | 1,000 USDC | 0 USDC, 0 GATED | pays `d`, gets 1,000 GATED | — |
| **Settle** by borrower, no fill, `d = 850` | reserve spends 850 | 150 USDC + 1,000 GATED | net 850 USDC for 1,000 GATED (worth 900 at 0.90) | keeps 850 borrowed, keeps 0 GATED | — |
| **Stranger settle** after maturity, `d = 850` | 0 | 150 USDC + 1,000 GATED | net 850 USDC for 1,000 GATED | keeps 850 borrowed, keeps 0 GATED | stranger pays 0 and receives 0 |
| **Settle** with `d = 1,040 > R` | reserve spends 1,000; caller tops up 40 | 0 USDC + 1,000 GATED | net 1,000 USDC for 1,000 GATED (worth 900 at 0.90) | pays 40 if borrower calls; keeps 850 borrowed | caller (if stranger) is not repaid |
| **Full liquidation** (`s = 1,000`, escrow `d = 0`), then settle | 0 | 1,000 USDC + 0 GATED | 0 | keeps 850 borrowed, 0 GATED | filler repays its assumed debt, redeems 1,000 NOTE for 1,000 GATED |
| **Partial liquidation** (`s > 0`, remaining escrow debt `d <= 1,000`), then settle | reserve spends `d` | `1,000 - d` USDC + `1,000 - s` GATED | net `d` USDC for `1,000 - s` GATED | keeps 850 borrowed, 0 GATED | filler repays its debt, redeems `s` NOTE for `s` GATED (no clawback) |
| **Clawback + two full fills** (`s = 1,000` each loan, 1,000 GATED clawed from loan A) | 0 | 1,000 USDC + 0 GATED | 0 | keeps 850 borrowed, 0 GATED | each filler redeems 1,000 NOTE for 500 GATED |
| **Cancel** before open | 0 | 1,000 USDC | 0 | keeps 1,000 GATED | — |

For the partial fill, `s` is set by Blend's auction and the tests assert only `s > 0` (`outsider_fill_cannot_take_note_or_gated`). On repayment instead of settlement, the borrower receives `1,000 - s` GATED and the buyer receives the full 1,000 USDC.

## What the code does not define

- **Fees.** No contract takes a fee from the buyer, borrower, cover, or redemption. There is no fee field or constant anywhere in `contracts/`.
- **Interest paid to the buyer.** Blend interest accrues on the borrower's USDC debt to the pool's USDC suppliers. On `repay` the borrower pays it; on `settle` the buyer's reserve pays it up to the reserve and the caller pays any excess. None of it is paid to the buyer as interest.
- **Liquidation price or bonus.** The tests observe Blend's fill results; Tidelock does not compute auction prices, `s`, or the filler's assumed debt.
- **A reward for `settle` callers.** No fee, reimbursement, or incentive is paid to a stranger who settles a loan or tops up a shortfall.
- **Recourse after a clawback or revocation.** There is no insurance fund, reserve, or alternate payout path. A revoked buyer cannot redirect GATED; a clawed-back asset is simply gone from the escrow.
- **Off-chain valuation or legal claim.** The contracts price nothing and define no legal rights; the oracle is Blend's mock in the tests and testnet runs.
