# Buyer economics

This document describes who pays what, and who receives what, in the covered-loan flow. Every formula is taken from the contracts on this branch; where the code does not define a number, that is stated instead of estimated. Test names refer to `gates/src/attacks.rs` unless another file is named. Amounts are in USDC or GATED units unless stroops are called out. All numeric examples use the test parameters (`C = 1,000`, `R = 1,000`, borrow `850`, mock oracle at 0.90 etc.); they are test values, not market data.

## Who the buyer is

The buyer is the party that reserves USDC for one loan. In `contracts/covered-escrow/src/lib.rs` and `contracts/cover/src/lib.rs`:

- `cover.open_loan(borrower, buyer, reserve, maturity)` requires the buyer's and the borrower's authorization and rejects `buyer == borrower` (`CoverError::InvalidParties`) and `reserve <= 0` (`CoverError::InvalidReserve`, `contracts/cover/src/lib.rs:271-276`). On this branch it checks that the cover is authorized on GATED (`281-285`), that the pool admin is the configured governor (`286-289`) and that NOTE's `l_factor` is zero (`290-292`). The hardened governor policy merging on `fix/governor-hardening` (unmerged) also checks the governor's `note()` and `cash()` getters.
- The escrow's constructor transfers `reserve` USDC from the buyer into the escrow (`contracts/covered-escrow/src/lib.rs:254-286`).
- Only the buyer can call `cancel` (`337-347`) and `claim` (`578-608`). Before `open`, the buyer can cancel a `Funded` escrow and recover the full reserve.
- The reserve cannot back a second loan: a second escrow pulls its own reserve from the buyer (`second_loan_needs_its_own_reserve`).

The buyer is not a Blend depositor. The reserve sits in the escrow and is never supplied to the pool. Blend interest accrues on the borrower's USDC debt and goes to the pool's USDC suppliers, not to the buyer. The buyer's only economic upside is the GATED it receives when a loan is settled instead of repaid.

## What the reserve covers

In `covered-escrow`:

- `open(collateral_amount, borrow_amount)` requires `borrow_amount <= reserve`; otherwise it fails with `EscrowError::ReserveBelowLoan` (`contracts/covered-escrow/src/lib.rs:296-298`). So the reserve is always at least the principal borrowed.
- Debt is read from Blend as `debt = ceil(d_tokens * d_rate / 1_000_000_000_000)` (`position_state`, `contracts/covered-escrow/src/lib.rs:160-180`). Let `R` be the reserve, `C` the GATED posted, `kept` the escrow's remaining NOTE collateral converted to NOTE underlying rounded up (`note_backing`, `183-194`), and `d` the escrow's USDC debt.
- **Ordinary `settle`:** `usable = cash` unless the loan was partially liquidated and `kept < C` with `d > buyer_cap` and `cash > buyer_cap`, in which case `usable = buyer_cap`, where `buyer_cap = min(R, R * kept / C)`. The caller tops up `max(0, d - usable)`; if that is above `max_topup` the call fails with `EscrowError::TopupTooLow` (`449-568`). The buyer is never asked for more than `usable`, and any shortfall above it is paid by whoever calls `settle`.
- **Decayed-bid partial fill (`bad_debt_fill`):** when a liquidation auction is live, `kept < C`, and `d > buyer_cap`, the escrow calls `cover.fill_auction`, which fills the rest of the auction from the cover's own Blend position and returns the cover's scaled-bid USDC debt `b` (`411-428`). Blend moves the escrow's residual debt to the backstop. The escrow pays `b` to the cover from cash up to `min(cash, buyer_cap)`; if `b` is larger, the caller tops up `max(0, b - min(cash, buyer_cap))`, capped by `max_topup`. The cover repays its debt and withdraws the filled NOTE lot to the escrow (`release_lot`, `433-473`), which burns it, pools orphans and settles. The buyer's cost is `min(b, cash, buyer_cap)`; the rest of the reserve stays in the escrow for `claim`. Test: `decayed_bid_partial_fill_settles_through_bad_debt`.
- Any reserve not used stays in the escrow. On `claim` the buyer receives the cash and GATED not backing orphaned NOTE (`578-608`).
- In `repay(max_amount)`, the reserve is not touched. The borrower pays the debt, and the escrow tries to return the full reserve to the buyer (`423-432`). If that transfer fails (for example, the buyer's trustline limit is zero), the escrow emits `cash_held` and keeps the reserve; `claim` retries it (`buyer_cannot_block_repay_by_refusing_reserve`).

The tests `settle_with_topup_covers_accrued_interest` and `settle_with_topup_too_low_fails_cleanly` show the shortfall path: they post 2,000 GATED and borrow the full 1,000 USDC reserve; after 10,000 blocks the debt exceeds the 1,000 USDC reserve, so settling requires a top-up equal to the shortfall, and a `max_topup` one stroop below it fails with `TopupTooLow` leaving the loan `Open`.

## What the buyer earns and risks

### Earnings

- **Repay:** the buyer gets exactly the reserve back and no GATED. Net earnings are zero. `open_then_borrower_repays_gets_gated_back_buyer_gets_reserve` asserts the buyer's USDC balance returns to the full reserve and the borrower receives the GATED.
- **Settle:** the buyer gives up the part of the reserve used to repay the Blend debt and receives the GATED not backing orphaned NOTE, plus any unused reserve. Let `d` be the Blend debt at settlement, `R` the reserve, `C` the GATED posted, `s` the NOTE seized by liquidation fillers (orphaned NOTE; `s = 0` if there was no fill), and `min(C, s)` the GATED moved to the shared pool. Then for an ordinary settle:
  - USDC left for the buyer: `max(0, R - d)` (the escrow's cash after the pool pulls `d`, assuming no other transfers into the escrow).
  - Buyer's net USDC cost: `R - max(0, R - d) = min(d, R)`.
  - GATED for the buyer: `C - min(C, s)` (in the normal case without a clawback, `C - s`).
  - In the decayed-bid bad-debt path, the buyer's cost is `min(b, cash, buyer_cap)` where `b` is the cover's fill bid, `buyer_cap = R * kept / C`, and `kept = C - s`; the buyer still receives `kept` GATED (for example 4.2925022 USDC for 10 GATED in `decayed_bid_partial_fill_settles_through_bad_debt`, while the backstop absorbs the residual debt).
  - With `C = 1000`, `d = 850`, `R = 1000`, `s = 0`, the buyer spends 850 USDC and receives 1,000 GATED. At the oracle mark of 0.90 that GATED is worth 900 USDC, an arithmetic margin of 50 USDC before interest and with no fee. This is a worked illustration, not a guaranteed return; the value depends on the price of GATED at claim time.
- No fee flows to any contract in the repo: there is no fee, spread, origination fee, or performance fee parameter in `cover`, `covered-escrow`, `note`, `pool-governor`, `title-desk` or `title-escrow`.

### Risks

- **Borrower default or settlement.** If the borrower does not repay and the loan is settled, the buyer's reserve is spent on the debt (capped at the buyer's fair share in the bad-debt path) and the buyer holds GATED. If GATED is worth less than what the buyer paid, the buyer loses the difference.
- **Liquidation.** An outsider who fills a liquidation auction takes `s` NOTE and a matching USDC debt. The buyer gets only `C - min(C, s)` GATED. The `min(C, s)` GATED that back the orphaned NOTE go to the cover's shared redemption pool for the orphaned-NOTE holder. On an ordinary settle the buyer still receives `max(0, R - d)` USDC; in the decayed-bid bad-debt path the buyer pays only `min(b, cash, buyer_cap)` and the backstop absorbs the residual escrow debt.
- **Clawback.** The issuer can claw back GATED from the escrow or from the cover's pooled GATED. If it hits an escrow before the buyer's `claim`, the buyer receives no GATED from that escrow but still receives the remaining cash (`clawback_on_one_loan_is_isolated`: loan A's buyer gets `RESERVE - debt_a` USDC and 0 GATED; loans B and C are untouched). A clawback from the pooled GATED reduces every orphaned-NOTE holder's rate pro rata (`cover_clawback_loss_is_shared_pro_rata`).
- **Revoked buyer or refused reserve transfer.** If the issuer revokes the buyer before `claim`, the GATED transfer fails, the GATED stays in the escrow, and the escrow emits a `gated_held` event with the buyer and amount. The buyer still receives any leftover USDC (`revoked_buyer_cannot_block_settlement`). If the buyer's USDC transfer fails on `repay`, the reserve stays in the escrow and the escrow emits `cash_held` (`buyer_cannot_block_repay_by_refusing_reserve`). The code has no path that sends GATED to another address, and `claim` can be retried after the issuer or trustline condition is fixed.
- **Unsettleable shortfall.** After `open`, the buyer has no unilateral exit: `cancel` works only in `Funded` (`buyer_can_cancel_funded_escrow`). If `d > R` and nobody repays or calls `settle` with enough `max_topup`, the loan stays `Open` and the buyer's reserve stays in the escrow. The buyer can call `settle` only on the same terms as any stranger (after maturity or while an auction is live), and would have to pay any top-up itself.
- **Foreign NOTE.** NOTE sent into the escrow by a liquidation winner does not block `repay` or `settle`, and does not change the buyer's payout: `repay` and `settle` burn only the NOTE withdrawn during that call, never `min(balance, outstanding)` (`foreign_note_cannot_lock_settlement`).

## Exits: who pays and who gets what

### 1. Repay (borrower, any time while `Open`)

`escrow.repay(max_amount)` requires the borrower's auth and `max_amount >= debt` (`MaxBelowDebt`, `repay_below_debt_fails_cleanly`).

| Party | Pays | Receives |
|---|---|---|
| Borrower | `max_amount` USDC (the excess above `debt` is refunded to the borrower) | GATED above orphaned NOTE backing: `C - min(C, s)`; with no fill, all `C` |
| Buyer | nothing | the full reserve `R` in USDC; if the transfer fails, the reserve stays in the escrow, `cash_held` is emitted, and `claim` retries it |
| Pool | — | `debt` USDC; NOTE collateral returned and burned |
| Orphaned-NOTE holder | — | keeps the claim on the `min(C, s)` GATED moved to the cover's shared pool |

Steps in code: borrower transfers `max_amount` USDC to the escrow; the pool is asked only for the requests it needs: `Repay` (if debt > 0), `DeleteLiquidationAuction` (if an auction is live), and `WithdrawCollateral` (if NOTE collateral remains) (`contracts/covered-escrow/src/lib.rs:380-411`). The escrow burns only the NOTE it withdrew in this call, calls `pool_orphans` to move `min(GATED held, orphans)` to the cover, refunds `escrow cash - R` to the borrower, tries to transfer `R` to the buyer (emitting `CashHeld` on failure), and transfers the remaining GATED to the borrower. Tests: `open_then_borrower_repays_gets_gated_back_buyer_gets_reserve`, `repay_clears_live_auction_and_returns_gated`, `repay_max_amount_absorbs_accrued_interest`, `buyer_cannot_block_repay_by_refusing_reserve`, `foreign_note_cannot_lock_settlement`, and `repay_and_claim` in the full-liquidation tests.

A repay of a loan whose debt was fully cleared by liquidation works the same way: `max_amount >= 0` passes, no Pool `Repay` request is sent, and the borrower's transferred USDC is refunded in full (`full_liquidation_fill_still_settles`).

### 2. Settle by the borrower (any time while `Open`)

`escrow.settle(borrower, max_topup)` is allowed at any time when the caller is the borrower, before maturity and without an auction.

| Party | Pays | Receives |
|---|---|---|
| Borrower | up to `max(0, d - usable)` USDC as a top-up (none when the reserve covers the debt) | keeps the USDC borrowed in `open` less any top-up; no GATED and no refund of the reserve |
| Buyer | nothing at settlement | on `claim`: the remaining escrow cash (`max(0, R - d)` in an ordinary settle) and the GATED `C - min(C, s)` |
| Pool | — | `d` USDC; NOTE collateral returned and burned |
| Orphaned-NOTE holder | — | claim on `min(C, s)` GATED in the shared pool |

The borrower receives nothing from the escrow at settlement; every remaining asset waits for the buyer's `claim`. Test: `settle_with_topup_covers_accrued_interest` (the borrower's balance falls by the shortfall, the escrow cash ends at zero, and the GATED stays in the escrow).

### 3. Settle by a stranger after maturity or while an auction is live

Same code path and same money movements as borrower settle. A caller who is not the borrower fails with `NotSettleable` while the loan is healthy and before maturity (`stranger_cannot_force_healthy_exit`). After maturity or while a liquidation auction is live (tested after maturity in `full_liquidation_fill_still_settles` and `zero_debt_with_collateral_still_settles`, and during a live auction in `open_then_settle_with_live_auction_buyer_claims_gated`, `decayed_bid_partial_fill_settles_through_bad_debt`), anyone may call.

| Party | Pays | Receives |
|---|---|---|
| Stranger caller | any top-up above the reserve or above the buyer's fair share (nothing unless the escrow is short) | nothing from any contract path |
| Borrower | the shortfall, if the stranger does not pay it | nothing |
| Buyer | nothing | on `claim`: remaining escrow cash and `C - min(C, s)` GATED |

The code defines no fee or reimbursement for calling `settle`. A stranger who tops up a shortfall has no on-chain claim on the GATED or on any repayment.

### 4. Liquidation (partial, full and decayed-bid partial)

When Blend marks the position unhealthy (`set_note_price(0_9000000)` followed by `start_note_liquidation` in the tests), a liquidation auction opens. Once the auction is live, the borrower or anyone may `settle`; alternatively, after the auction delay (300 blocks in the tests), a filler can call Blend's `FillUserLiquidation` via `pool.submit`.

- The filler is not authorized on GATED and not registered with NOTE, so it cannot withdraw the seized NOTE (`outsider_fill_cannot_take_note_or_gated`, `unauthorized_outsider_cannot_register_or_withdraw_note`).
- The fill gives the filler part or all of the NOTE collateral and a matching part of the loan's USDC debt (`outsider_debt > 0`, asserted in `orphaned_note_redeems_from_shared_pool`; the tests do not pin the exact split). The filler repays that USDC debt in full before withdrawing the NOTE (`liquidator_withdraws_note`).
- Orphaned NOTE stays counted at the cover until it is synced into the shared pool. Anyone may call `escrow.sync_orphans()` while the loan is `Open` or `Settled` (`contracts/covered-escrow/src/lib.rs:351-358`), and `repay` and `settle` call the same logic after burning their own NOTE (`237-249`, `417`, `508`, `564`). The escrow computes `orphans = outstanding - own NOTE collateral` rounded up, tries to transfer `min(GATED held, orphans)` to the cover, and only if that transfer succeeds calls `pool_orphans`; the cover recomputes `orphans` from Blend's position itself and adds `orphans` to `pooled_notes` and the moved GATED to `pooled_gated` (`contracts/cover/src/lib.rs:380-404`). If the GATED transfer fails (for example after issuer deauthorization), nothing is recorded and the orphans stay outstanding until a later `sync_orphans` succeeds (`settle_succeeds_with_escrow_deauthorized`, `repay_succeeds_with_cover_deauthorized`).
- To redeem, the issuer must authorize the filler on GATED, the cover must register it with `register_redeemer`, the filler withdraws the NOTE from the pool, and starts redemption with `request_redeem(holder, amount, min_payout)` (`contracts/cover/src/lib.rs:501-535`). Redemption is two-step with a 17,280-ledger delay; see section 5 below.

**Partial fill** (50% fill at 0.90 after 300 blocks in `outsider_fill_cannot_take_note_or_gated`). Let `s` be the NOTE seized (tested as `s > 0`; `s = C - withdrawn NOTE burned`) and `d` the escrow's remaining USDC debt after the fill (850 minus the debt the filler took on, plus any accrued interest). If no clawback occurs:

| Party | Pays | Receives |
|---|---|---|
| Filler | its assumed USDC debt to Blend | `s` GATED after redeeming its `s` NOTE (1:1 without clawback) |
| Buyer | nothing | on `claim`: `max(0, R - d)` USDC and `C - min(C, s)` GATED |
| Borrower | `d` on repay, or the top-up on settle | on repay, `C - min(C, s)` GATED; on settle, nothing |
| Shared pool | — | temporarily holds `min(C, s)` GATED until the filler completes redemption |

The tests do not define `s` for a given fill; Blend's auction math sets it. `outsider_fill_cannot_take_note_or_gated` asserts `s > 0`, `pooled_notes == s`, `pooled_gated == s`, and the buyer's GATED is `C - s`.

**Full fill** (100% fill at 0.90 after 300 blocks in `full_liquidation_fill_still_settles`). The escrow's Blend position ends with no liabilities and no collateral, and Blend moves unpaid debt to the backstop (asserted `backstop_debt > 0`). So `s = 1000`, `d = 0`:

| Party | Pays | Receives |
|---|---|---|
| Filler | its assumed USDC debt to Blend | 1,000 GATED after redeeming 1,000 NOTE (no clawback) |
| Buyer | nothing | on `claim`: 1,000 USDC (full reserve) and 0 GATED |
| Borrower | nothing on settle; on repay, the transferred `max_amount` is refunded in full | keeps the 850 USDC borrowed; 0 GATED from the loan |
| Backstop | — | carries the unpaid debt Blend moved to it |

A 100% fill at 0.85 after 150 blocks clears the escrow's debt but leaves some collateral in the escrow (`zero_debt_with_collateral_still_settles`); the split there is again set by Blend.

**Decayed-bid partial fill** (`decayed_bid_partial_fill_settles_through_bad_debt`). Setup: `C = 1,000 GATED`, loan `850 USDC`, `R = 1,000 USDC`; price 0.90, auction opens, 300 blocks pass, and a first filler fills 99%. That leaves `kept = 10 GATED` (1% of the collateral, `10 * SCALAR_7`) and escrow debt `remaining_debt = 4_250_427_129` stroops (`425.0427129 USDC`). `buyer_cap = R * kept / C = 10 USDC`. The backstop liability is 0 before the settle. A stranger calls `settle(stranger, 0)`:

1. `bad_debt_fill` is true (auction live, `kept < C`, `debt > buyer_cap`). `cover.fill_auction(escrow)` submits Blend's fill request for the remaining auction from the cover's own position. The cover takes the remaining 10 NOTE lot and a scaled-bid USDC debt of `42_925_022` stroops (`4.2925022 USDC`), returned as `cover_bid`.
2. `cover_bid` is below `buyer_cap` (10 USDC) and below the escrow cash (1,000 USDC), so the stranger's top-up is 0. The escrow transfers `4.2925022 USDC` from the reserve to the cover; `cover.release_lot` uses it to repay the cover's pool debt and withdraws the 10 NOTE lot to the escrow.
3. The escrow burns the 10 NOTE, then `pool_orphans` moves the `990` GATED backing the first filler's 990 orphaned NOTE to the cover (`pooled_notes = 990`, `pooled_gated = 990`) and marks the loan `Settled`. Blend moves the residual escrow debt to the backstop: the test asserts the backstop's USDC liability rises from `0` to `4_207_500_000` dTokens (the test comment puts this at `420.7502 USDC`).
4. The buyer claims `9_957_074_978` stroops (`995.7074978 USDC`, `RESERVE - 42_925_022`) and the `10 GATED` kept lot. The buyer's net cost is `4.2925022 USDC` for 10 GATED.
5. The first filler still holds 990 NOTE, repays its Blend debt, withdraws the 990 NOTE and redeems 990 GATED 1:1 from the pool (`liquidator_repays_withdraws_and_redeems`).

| Party | Pays | Receives |
|---|---|---|
| First filler | its assumed USDC debt to Blend (on its 99% fill) | 990 GATED after redeeming 990 NOTE (no clawback) |
| Cover | temporarily carries the `4.2925022 USDC` scaled bid and the 10 NOTE lot; repaid by the escrow | — |
| Buyer | `4.2925022 USDC` from the reserve (the cover bid, below its 10 USDC cap) | `995.7074978 USDC` back on `claim` and `10 GATED` |
| Stranger settler | 0 top-up | 0 |
| Backstop | — | carries `4_207_500_000` dTokens of residual debt |

### 5. Shared redemption pool and two-step redemption

`request_redeem(holder, amount, min_payout)` (`contracts/cover/src/lib.rs:501-535`):

- `amount <= 0 || min_payout < 0` fails `InvalidAmount`; the holder must authorize.
- A holder with a pending request fails `RedeemPending`.
- `amount > pooled_notes - pending` fails `ExceedsOutstanding`; pending requests are capped at the unrequested part of the pool.
- The cover burns `amount` NOTE from the holder immediately, adds `amount` to `PendingNotes`, and stores `{amount, min_payout, ready_ledger = sequence + 17280}` (`DAY_IN_LEDGERS` is 17,280 at line 42). Test: `redeem_stranger_cannot_burn_holders_note` (stranger cannot request for another holder).

`complete_redeem(holder)` (`contracts/cover/src/lib.rs:542-580`) may be called by anyone after `ready_ledger`:

- No request fails `NoRedeemRequest`; before `ready_ledger` fails `RedeemTooEarly`; `request.amount > pooled_notes` fails `ExceedsOutstanding`.
- `payout = floor(amount * pooled_gated / pooled_notes)`, where `pooled_gated = min(stored PooledGated, cover's live GATED balance)` (`available_pooled_gated`, `191-199`).
- `payout < min_payout` fails `PayoutBelowMin`; `payout == 0` fails `ZeroPayout`. Both revert the completion and leave the request pending.
- Otherwise the request is removed, `PendingNotes` and `PooledNotes` fall by `amount`, `PooledGated` falls by `payout`, and `payout` GATED is transferred to `holder`.

So the rate is fixed at completion, not at request time. The 17,280-ledger delay gives holders and keepers time to `sync_orphans` an impaired open loan into the pool before anyone is paid. Tests: `redeem_delay_and_min_payout` (too early at `REDEEM_DELAY - 1`, completes at `REDEEM_DELAY`, below `min_payout` reverts and stays pending, second request fails `RedeemPending`, further cover clawback still leaves payout below minimum), `redeem_zero_payout_reverts_and_stranger_can_complete_for_holder` (zero GATED gives `ZeroPayout`; a stranger with no auth can complete another holder's request and only the holder is paid), `open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata` (pending cap and delay), `rounding_never_overpays`, `orphaned_note_redeems_from_shared_pool` (failed GATED transfer on completion reverts and leaves the request pending).

### 6. Clawback

Clawback is an issuer action on the GATED Stellar Asset Contract, not a Tidelock entry point. It can hit an open escrow before liquidation, reduce the GATED a settled loan moves into the shared pool, or take GATED directly from the cover's pool.

**Before any liquidation** (`clawback_on_one_loan_is_isolated`): the issuer claws back loan A's 1,000 GATED. The escrow holds 0 GATED while its outstanding NOTE is still 1,000, and the cover refuses to mint more NOTE for it (`InsufficientBacking`). On settlement the buyer's reserve pays the debt; the buyer receives `R - debt_a` USDC and 0 GATED. Loans B and C settle and repay normally.

**From an escrow after full fills, shared pro rata** (`clawback_loss_is_shared_pro_rata`): two loans each posted 1,000 GATED, each fully filled (1,000 NOTE seized per loan), and the issuer claws back 1,000 GATED from loan A before settlement. Both settle:

- `pooled_notes = 2,000`, `pooled_gated = 1,000`.
- Each filler holds 1,000 NOTE and requests/redeems; after the delay each gets `floor(1,000 * 1,000 / 2,000) = 500` GATED.
- Each filler loses 500 GATED against the 1,000 its NOTE was minted for; the loss from loan A is shared equally because both loans' orphaned NOTE entered one pool.

**From the cover after settlement, shared pro rata** (`cover_clawback_loss_is_shared_pro_rata`): two loans each fully filled and settled give `pooled_notes = 2,000`, `pooled_gated = 2,000`. The issuer claws back 1,000 GATED from the cover, so the cover holds 1,000 and `pooled_gated()` returns `min(2,000, 1,000) = 1,000`. Each filler's 1,000 NOTE redeems for 500 GATED. A later healthy loan that settles into the now-empty pool joins at par (1,000 NOTE redeems 1,000 GATED) and is not diluted by the earlier clawback.

**Sync during the redemption delay** (`open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata`): loan B is settled with 1,000 pooled NOTE/GATED; loan A is still `Open`, is clawed back 1,000 GATED, and has not been synced. B's holder requests 1,000 NOTE while the pool still shows only B's backing (1,000/1,000). Before B's delay finishes, `sync_orphans` on A adds 1,000 orphaned NOTE and 0 GATED, making the pool 2,000 NOTE / 1,000 GATED. B's completion pays 500, not 1,000; A's later redemption pays 500. The delay is what lets the impaired loan reach the rate before completion.

**Rounding** (`rounding_never_overpays`): with 1 stroop clawed back from a full fill, `pooled_notes = 1,000 GATED` and `pooled_gated = 1,000 GATED - 1 stroop`. Every `complete_redeem` pays `floor(amount * pooled_gated / pooled_notes)`. After 100 redemptions of 1,000,000 stroops, the remaining pool still equals the exact arithmetic remainder; the final redemption of all remaining NOTE empties `pooled_gated`, and the total paid never exceeds what the pool held. The dust stays in the pool until the last NOTE is redeemed.

**Failed transfer** (`orphaned_note_redeems_from_shared_pool`): because `request_redeem` burns the NOTE immediately, the NOTE is already gone when completion runs. If the holder's GATED authorization is revoked, `complete_redeem` reverts, the request stays pending, the pool totals are unchanged, and completion succeeds once the issuer re-authorizes the holder. In the earlier single-step design the whole redeem reverted; now the request survives the failed transfer.

**Who bears the loss:** orphaned-NOTE holders, pro rata through the single market-wide pool, whether the clawback hits an escrow or the cover. Other loans' borrowers and buyers are not affected by a clawback on another loan; the buyer of a clawed escrow loses the GATED but keeps the remaining cash (`max(0, R - d)` in an ordinary settle).

### 7. Cancel

`escrow.cancel()` works only in `Funded` (before `open`) and only for the buyer (`buyer_can_cancel_funded_escrow`).

| Party | Pays | Receives |
|---|---|---|
| Buyer | nothing | the full reserve `R` in USDC |
| Borrower | nothing | — (its GATED never moved) |

The status becomes `Settled`, so a later `open` fails with `WrongState` and `claim` fails with `NothingToClaim`. `cancel` on an `Open` loan fails with `WrongState`. There is no fee and no interest because no loan was opened.

### 8. Settlement without GATED authorization

If the issuer deauthorizes the escrow or the cover, `settle` and `repay` still settle the loan. The GATED transfer to the cover fails harmlessly: `pool_orphans` returns without calling the cover, so orphans stay outstanding and GATED stays reserved in the escrow (`contracts/covered-escrow/src/lib.rs:237-249`). Once re-authorized, anyone can call `sync_orphans` to move the reserved GATED into the pool.

- With the cover deauthorized (`settle_succeeds_with_cover_deauthorized`): settle succeeds, buyer's `claim` gets `C - orphans` GATED and the escrow keeps `orphans` GATED; after re-authorization `sync_orphans` moves them to the cover.
- With the escrow deauthorized (`settle_succeeds_with_escrow_deauthorized`): settle succeeds, `claim` delivers the buyer's cash (`7_853_748_925` stroops in the test) and no GATED while the whole `C` stays in the escrow; after re-authorization and sync, the escrow keeps `orphans` and the buyer claims `C - orphans`.
- Repay with the cover deauthorized (`repay_succeeds_with_cover_deauthorized`): repay succeeds, borrower receives `C - orphans` GATED, escrow keeps `orphans` until sync after re-authorization, and buyer gets the full reserve.

## Worked example with the test numbers

Setup used by the main attack and covered-loan tests: `C = 1,000 GATED`, loan `= 850 USDC`, `R = 1,000 USDC`; the NOTE price is moved to `0.90` (`set_note_price(0_9000000)`). `d` is Blend's reported USDC debt (`ceil(d_tokens * d_rate / 1e12)`). At a constant `d_rate`, `d = 850` before interest accrues; the tests assert only that `d` rises above the reserve after 10,000 blocks (in the full-borrow top-up tests), not a fixed figure.

**Open:** buyer `-1,000 USDC`; escrow `+1,000 USDC`. Borrower `-1,000 GATED`; escrow `+1,000 GATED`. Cover mints `1,000 NOTE` to the escrow; the escrow supplies `1,000 NOTE` to Blend; Blend sends `850 USDC` to the borrower.

| Exit | Buyer pays | Buyer receives | Buyer net | Borrower | Orphaned-NOTE holder |
|---|---|---|---|---|---|
| **Repay**, no fill, `d = 850` | 0 | 1,000 USDC (or held with `cash_held`, later `claim`) | 0 USDC, 0 GATED | pays 850 (refunded if more sent), gets 1,000 GATED | — |
| **Repay**, after interest, `d > 850` | 0 | 1,000 USDC | 0 USDC, 0 GATED | pays `d`, gets 1,000 GATED | — |
| **Settle** by borrower, no fill, `d = 850` | reserve spends 850 | 150 USDC + 1,000 GATED | net 850 USDC for 1,000 GATED (worth 900 at 0.90) | keeps 850 borrowed, keeps 0 GATED | — |
| **Stranger settle** after maturity, `d = 850` | 0 | 150 USDC + 1,000 GATED | net 850 USDC for 1,000 GATED | keeps 850 borrowed, 0 GATED | stranger pays 0 and receives 0 |
| **Settle** with `d = 1,040 > R` | reserve spends 1,000; caller tops up 40 | 0 USDC + 1,000 GATED | net 1,000 USDC for 1,000 GATED (worth 900 at 0.90) | pays 40 if borrower calls; keeps 850 borrowed | caller (if stranger) is not repaid |
| **Full liquidation** (`s = 1,000`, escrow `d = 0`), then settle | 0 | 1,000 USDC + 0 GATED | 0 | keeps 850 borrowed, 0 GATED | filler repays its assumed debt, redeems 1,000 NOTE for 1,000 GATED |
| **Partial liquidation** (`s > 0`, remaining escrow debt `d <= 1,000`), then settle | reserve spends `d` | `1,000 - d` USDC + `1,000 - s` GATED | net `d` USDC for `1,000 - s` GATED | keeps 850 borrowed, 0 GATED | filler repays its debt, redeems `s` NOTE for `s` GATED (no clawback) |
| **Decayed-bid partial fill** (99% fill at 0.90; `kept = 10 GATED`; debt 425.0427129; cover bid 4.2925022) | reserve spends 4.2925022 | 995.7074978 USDC + 10 GATED | net 4.2925022 USDC for 10 GATED; backstop carries 4,207,500,000 dTokens | keeps 850 borrowed, 0 GATED | first filler redeems 990 NOTE for 990 GATED; settler pays 0 |
| **Clawback + two full fills from escrow** (`s = 1,000` each loan, 1,000 GATED clawed from loan A) | 0 | 1,000 USDC + 0 GATED | 0 | keeps 850 borrowed, 0 GATED | each filler redeems 1,000 NOTE for 500 GATED |
| **Clawback from cover** (two full fills settled, 1,000 of 2,000 pooled GATED clawed) | 0 | 1,000 USDC + 0 GATED | 0 | keeps 850 borrowed, 0 GATED | each filler redeems 1,000 NOTE for 500 GATED; a later healthy loan joins an empty pool at par |
| **Cancel** before open | 0 | 1,000 USDC | 0 | keeps 1,000 GATED | — |

For the partial fill, `s` is set by Blend's auction and the tests assert only `s > 0` (`outsider_fill_cannot_take_note_or_gated`). On repayment instead of settlement, the borrower receives `1,000 - s` GATED and the buyer receives the full 1,000 USDC.

## Capital efficiency

- **Full reserve per loan.** The buyer reserves at least the principal (`borrow <= reserve`; `ReserveBelowLoan`) and one reserve cannot back a second loan (`second_loan_needs_its_own_reserve`). Two loans need two reserves.
- **The reserve does not earn.** It stays idle in the escrow and is never supplied to Blend, so the buyer receives no Blend interest or other yield. Blend interest on the borrower's debt goes to the pool's USDC suppliers.
- **The reserve comes back when unused.** Repay returns the full reserve; ordinary settlement returns `max(0, R - d)` on `claim`; a decayed-bid settlement returns the reserve above the buyer's fair share; `cancel` returns all of it before `open`. Recovered USDC can be reused for another loan.
- **Interest above the reserve is not pre-funded.** When `d > R`, a settle caller must top up `d - R` (or the excess above the buyer's cap in the bad-debt path), capped by `max_topup`; the buyer is never asked for more. The buyer's downside is capped at the reserve.
- **The cost of the guarantee is no leverage and no yield on the reserve.** The buyer's return is the value of the GATED received minus the USDC paid, less the opportunity cost of idle reserve. In the test case (`C = 1,000`, `d = 850`, `R = 1,000`, mock price 0.90), 850 USDC paid for 1,000 GATED marked at 900 USDC is a 50 USDC arithmetic difference before interest above the reserve, clawback, or opportunity cost. This uses test values, not market data.
- **No fee parameters.** No contract charges the buyer or any other party, so there is no fee revenue that offsets the idle-reserve cost. Any fee or yield distribution would be a contract change, not present on this branch.

## Assumed vs implemented

| Item | Status | Evidence |
|---|---|---|
| One reserve per loan; `borrow <= reserve`; reserve held in escrow, not supplied to Blend | Implemented | `contracts/covered-escrow/src/lib.rs` `open`; `second_loan_needs_its_own_reserve` |
| Full reserve returned on repay or cancel; unused reserve returned on claim | Implemented | `open_then_borrower_repays_gets_gated_back_buyer_gets_reserve`, `buyer_can_cancel_funded_escrow`, `buyer_cannot_block_repay_by_refusing_reserve` |
| Settlement pays debt from the reserve, caller top-up for any shortfall, capped by `max_topup` | Implemented | `settle_with_topup_covers_accrued_interest`, `settle_with_topup_too_low_fails_cleanly` |
| Decayed-bid bad-debt path caps the buyer at `buyer_cap` and lets the backstop absorb residual debt | Implemented | `decayed_bid_partial_fill_settles_through_bad_debt` |
| Shared pro-rata redemption, delayed two-step request with `min_payout` | Implemented | `orphaned_note_redeems_from_shared_pool`, `redeem_delay_and_min_payout`, `clawback_loss_is_shared_pro_rata`, `cover_clawback_loss_is_shared_pro_rata` |
| No fee, no buyer yield, no keeper reward | Implemented (absent) | No fee or reward field in `contracts/` |
| Buyer can exit an `Open` loan unilaterally | Not supported | `cancel` works only while `Funded`; after `open` the buyer depends on repay, a settle caller, or claim |
| GATED market price and realised value; buyer's opportunity cost | Assumed / off-chain test values | Mock oracle is moved to 0.90 or 0.85 in tests; no contract prices GATED and no market data is claimed |
| Buyer demand for full-reserve cover; issuer approves the cover, each escrow and each redeemer | Assumed / off-chain | Not testable in code; no market data is claimed |
| Legal redemption and enforceability of issuer controls | Assumed / off-chain | Issuer keys, flags and oracle are mocked in tests and testnet |

## What the code does not define

- **Fees.** No contract takes a fee from the buyer, borrower, cover, or redemption. There is no fee field or constant anywhere in `contracts/`.
- **Interest paid to the buyer.** Blend interest accrues on the borrower's USDC debt to the pool's USDC suppliers. On `repay` the borrower pays it; on `settle` the buyer's reserve pays it up to the reserve or the buyer's fair share, and the caller pays any excess. None of it is paid to the buyer as interest.
- **Liquidation price or bonus.** The tests observe Blend's fill results; Tidelock does not compute auction prices, `s`, `b`, or the filler's assumed debt.
- **A reward for `settle`, `sync_orphans` or `complete_redeem` callers.** No fee, reimbursement, or incentive is paid to a stranger who calls these; `complete_redeem` always pays the holder, never the caller. The keeper service being built on `lane/controller` in `keeper/` is meant to make these calls on a schedule; see `SECURITY.md`.
- **Recourse after a clawback or revocation.** There is no insurance fund, reserve, or alternate payout path. A revoked buyer cannot redirect GATED; a clawed-back asset is simply gone from the escrow or the cover.
- **A cancel path for a pending redemption request.** Once `request_redeem` burns the holder's NOTE, the request can only complete after the delay; if it is below `min_payout` or zero it stays pending (`redeem_delay_and_min_payout`, `redeem_zero_payout_reverts_and_stranger_can_complete_for_holder`).
- **Off-chain valuation or legal claim.** The contracts price nothing and define no legal rights; the oracle is Blend's mock in the tests and testnet runs.
