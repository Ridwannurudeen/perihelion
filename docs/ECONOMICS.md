# Buyer economics

This document describes who pays what, and who receives what, in the covered-loan flow. Every formula is taken from the contracts on this branch (`06fffc2`; its contracts and gates match this branch's HEAD); where the code does not define a number, that is stated instead of estimated. Test names refer to `gates/src/attacks.rs` unless another file is named. Amounts are in USDC or GATED units unless stroops are called out. All numeric examples use the test parameters (`C = 1,000`, `R = 1,000`, borrow `850`, mock oracle at 0.90 etc.); they are test values, not market data. Backstop figures are debt accounting units (`dTokens`); where a USDC equivalent is given, it is converted at the test's recorded reserve `d_rate` and is an accounting liability, not a realized cash loss.

## Measured local gate experiments (Priority 4)

These are **LOCAL gate-test results** against Blend v2's pinned wasm and the repository contracts (tests in `gates/src/audit.rs` and `gates/src/pool_status.rs` on branch `audit/contracts`); no testnet or mainnet transactions were sent. The buyer-economics figures below are measured test values, not market data.

- **Matched issuer freeze (Experiment A).** `experiment_a_normal_settlement_matched_direct_and_covered`, `experiment_a_frozen_escrow_settlement_and_recovery` (`gates/src/audit.rs`). Matched terms: 1,000 GATED collateral, 850 USDC borrow, 1,000 USDC reserve, mock oracle 0.90, auction age 300 ledgers, no prior fill; debt at settlement attempt was 850.0004272 USDC in both markets. With normal authorization a third-party settle succeeds in both markets, remaining escrow debt is 0, the buyer recovers 149.9995728 USDC and 1,000 GATED, and Blend ends with 0 raw GATED (it held 1,000 raw GATED while the direct loan was open and 1,000 NOTE for the covered loan). With the escrow deauthorized on GATED, a third party cannot settle the directly collateralized loan: the loan stays `Open` with 850.0004272 USDC debt and 1,000 raw GATED in Blend, and the buyer recovers 0 before recovery. In the same frozen-issuer setup the covered loan settles to zero debt: Blend holds 0 raw GATED, the issuer's revocation keeps all 1,000 GATED shares reserved in the escrow, and the buyer recovers 149.9995728 USDC while holding 0 GATED. After escrow authorization is restored, the direct loan's third-party settle and buyer claim succeed and the covered buyer's claim succeeds; final buyer cash and GATED are 149.9995728 USDC and 1,000 GATED in both markets, and both escrow balances are 0.
- **Liquidation timing controls (Experiment B).** `experiment_b_liquidation_timing_controls`, `experiment_b_insufficient_funding_and_zero_contribution`, `experiment_b_inactive_pool_waiting_periods` (`gates/src/audit.rs`). Matched covered loans: 1,000 NOTE collateral, 850 USDC borrow, 1,000 USDC reserve, mock oracle 0.90; auction age is contract elapsed ledgers. (1) Prompt settle at age 0 with no fill: escrow debt 850.0000015 USDC, buyer spends 850.0000015 USDC and gets 149.9999985 USDC and 1,000 GATED back, caller contributes 0, bidder debt N/A (no bidder), backstop liability change 0. (2) Delayed settle at age 300 with no fill: escrow debt 850.0004272 USDC, buyer spends 850.0004272 USDC and gets 149.9995728 USDC and 1,000 GATED back, caller contributes 0, bidder debt N/A (no bidder), backstop liability change 0. (3) Delayed settle at age 300 after a 99% outside fill: escrow debt 429.2502158 USDC, buyer spends 4.2500022 USDC and gets 995.7499978 USDC and 10 GATED back, caller contributes 0, the bidder owed 420.7502115 USDC after settlement, repaid it in full, then redeemed 990 GATED, and the backstop liability changes by +4,250,000,000 dTokens (debt accounting units). Buyer and bidder GATED sum to the original 1,000. Funding controls on a full-reserve loan (850 USDC borrow and reserve against 1,000 GATED, age 300): debt 850.0004272 USDC, reserve 850.0000000, shortfall 0.0004272 USDC (4,272 stroops). Zero caller contribution and `max_topup = shortfall - 1` (4,271 stroops) fail `TopupTooLow`, leave the loan `Open`, and keep the 850 USDC in escrow; `max_topup = shortfall` succeeds, a stranger contributes 0.0004272 USDC, the buyer spends 850.0000000 USDC and receives 1,000 GATED, and the buyer gets 0 cash back. On an on-ice (status 3) or frozen (status 5) pool, settle at age 300 fails `AuctionDecaying` and leaves the loan `Open` with 0 backstop debt; at age 500 it succeeds, the buyer spends 850.0007111 USDC and receives 1,000 GATED, and the backstop liability change is 0.
- **Issuer never authorizes the pool for GATED (Experiment C).** `experiment_c_pool_never_authorized_for_gated` (`gates/src/audit.rs`). Two-reserve local deployment (USDC and NOTE): at every checked stage — after the covered loan opens, after the 100% liquidation fill, after borrower settlement, after bidder authorization, cover registration, debt repayment, NOTE withdrawal and redemption request, and after redemption completion — `gated.admin.authorized(pool)` is false and the pool holds 0 raw GATED. GATED moves borrower -> escrow (1,000 GATED), escrow -> cover at settlement (1,000 GATED), and cover -> bidder at completion (1,000 GATED); Blend collateral is 1,000 NOTE. The official testnet pool's per-transaction TGATE deltas were not measured.
- **Auction-position comparison (Experiment D).** `experiment_d_matched_auction_positions_and_approval_paths` (`gates/src/audit.rs`), `stranger_settles_intact_direct_escrow_at_exact_maturity_and_buyer_claims_both` (`gates/src/gate_cd.rs`). Matched full fills at oracle 0.90, auction age 300 ledgers, 1,000 collateral, 850 USDC borrow and 1,000 USDC reserve, each filled by a fresh unapproved bidder. Each bidder acquires a 1,000-token position (1,000 GATED / 10,000,000,000 bTokens direct; 1,000 NOTE / 10,000,000,000 bTokens covered) and assumes 425.0002136 USDC debt. Both can borrow another 100 USDC against the position. After both bidders repay their entire debt, including the additional 100 USDC borrow, withdrawing the restricted token before approval is rejected in both cases; covered registration before issuer approval fails `CoverError::NotAuthorized`. Direct delivery needs only the issuer's GATED authorization of the bidder; covered delivery needs issuer GATED authorization plus cover `register_redeemer` (NOTE registration), and issuer authorization alone still fails `NoteError::NotAllowed` on NOTE withdrawal. Before delivery, Blend holds 1,000 raw GATED in the direct case; in the covered case the cover holds 1,000 GATED and Blend holds 0 raw GATED. The direct bidder receives 1,000 GATED immediately after withdrawal; the covered bidder receives 1,000 GATED after NOTE withdrawal, `request_redeem`, the 17,280-ledger delay and `complete_redeem`. Final bidder GATED is 1,000 in both. For the direct loan with intact collateral and a stranger caller, settlement at `maturity - 1` second fails `NotSettleable`; at exact `maturity` it settles, the buyer receives the remaining escrow USDC and all 1,000 GATED, both escrow balances are 0, and a repeated claim fails `NothingToClaim`.
- **Mixed-fill regression.** `funded_mixed_fill_settles_and_reconciles_cash` (`gates/src/pool_status.rs`) adds the funded ordinary settlement after mixed early/late fills alongside the existing zero-top-up failure (`early_then_late_partial_fills_do_not_settle_over_live_debt`). It asserts that zero and `shortfall - 1` caller top-ups fail `TopupTooLow` with no state change; exact caller funding succeeds; the buyer pays `buyer_cap` and receives the kept GATED; USDC is conserved across buyer, caller, borrower, escrow, Blend pool, cover and liquidator (net 0); GATED is conserved at 1,000 across buyer, cover and escrow; the pool receives the full debt and backstop debt stays 0.

## Who the buyer is

The buyer is the party that reserves USDC for one loan. In `contracts/covered-escrow/src/lib.rs` and `contracts/cover/src/lib.rs`:

- `cover.open_loan(borrower, buyer, reserve, maturity)` requires the buyer's and the borrower's authorization and rejects `buyer == borrower` (`CoverError::InvalidParties`) and `reserve <= 0` (`CoverError::InvalidReserve`, `contracts/cover/src/lib.rs:291-299`). On this branch it checks that the cover is authorized on GATED (`301-305`), that the pool admin is the configured governor and that the governor's `note()` and `cash()` match the cover's (`307-313`), and that NOTE's `l_factor` is zero (`314-316`).
- The escrow's constructor transfers `reserve` USDC from the buyer into the escrow (`contracts/covered-escrow/src/lib.rs:349-381`).
- Only the buyer can call `cancel` (`432-442`) and `claim` (`742-772`). Before `open`, the buyer can cancel a `Funded` escrow and recover the full reserve.
- The reserve cannot back a second loan: a second escrow pulls its own reserve from the buyer (`second_loan_needs_its_own_reserve`).

The buyer is not a Blend depositor. The reserve sits in the escrow and is never supplied to the pool. Blend interest accrues on the borrower's USDC debt and goes to the pool's USDC suppliers, not to the buyer. The buyer's only economic upside is the GATED it receives when a loan is settled instead of repaid.

## What the reserve covers

In `covered-escrow`:

- `open(collateral_amount, borrow_amount)` requires `borrow_amount <= reserve`; otherwise it fails with `EscrowError::ReserveBelowLoan` (`contracts/covered-escrow/src/lib.rs:386-393`). So the reserve is always at least the principal borrowed.
- Debt is read from Blend as `debt = ceil(d_tokens * d_rate / 1_000_000_000_000)` (`position_state`, `contracts/covered-escrow/src/lib.rs:194-214`). Let `R` be the reserve, `C` the GATED posted, `kept` the escrow's remaining NOTE collateral converted to NOTE underlying rounded up at the reserve's `b_rate` (`note_backing`, `217-225`; `b_rate` stays one, see section 4), and `d` the escrow's USDC debt.
- **Ordinary `settle`:** `usable = cash` unless the loan was partially liquidated and `kept < C` with `d > buyer_cap` and `cash > buyer_cap`, in which case `usable = buyer_cap`, where `buyer_cap = min(R, R * kept / C)`. The caller tops up `max(0, d - usable)`; if that is above `max_topup` the call fails with `EscrowError::TopupTooLow` (`contracts/covered-escrow/src/lib.rs:668-693`). The buyer is never asked for more than `usable`, and any shortfall above it is paid by whoever calls `settle`. **Ordinary-settlement cap example:** with `R = 1,000`, `d = 600` and half the collateral remaining (`kept = 500`, `C = 1,000`), `buyer_cap = min(1,000, 1,000 * 500 / 1,000) = 500`. Buyer-funded cash is capped at 500 USDC; the caller must provide the other 100 USDC. This is the same `buyer_cap` rule the bad-debt path uses, applied on the ordinary path without a cover fill. The existing mixed-fill test `early_then_late_partial_fills_do_not_settle_over_live_debt` verifies rejection with insufficient top-up and eventual settlement through a replacement auction; the funded mixed-fill regression `funded_mixed_fill_settles_and_reconciles_cash` (`gates/src/pool_status.rs`) is now measured locally: zero and `shortfall - 1` top-ups fail `TopupTooLow` with no state change, exact caller funding succeeds, the buyer pays `buyer_cap` and receives the kept GATED, USDC is conserved across buyer, caller, borrower, escrow, Blend pool, cover and liquidator (net 0), GATED is conserved at 1,000 across buyer, cover and escrow, the pool receives the full debt and backstop debt stays 0. This example follows the code's `buyer_cap` formula.
- **Decayed-bid partial fill (`bad_debt_fill`):** this branch runs when NOTE collateral remains, the auction lot covers all remaining NOTE (`lot_is_all`), `kept < C`, and `d > buyer_cap`; otherwise the normal path asks for a top-up instead of marking the loan settled over live Blend debt (`contracts/covered-escrow/src/lib.rs:592-618`; `early_then_late_partial_fills_do_not_settle_over_live_debt`, `gates/src/pool_status.rs`). The escrow estimates the decayed bid `estimated_bid` (`auction_bid`, `229-248`), sets `usable = min(cash, buyer_cap)`, pulls `min(max(0, estimated_bid - usable), max_topup)` from the caller before the fill, sends the cover `offer = escrow cash including the top-up` and calls `cover.fill_auction(escrow, offer)`. The cover fills from its own Blend position and repays any scaled bid in one `submit`, then withdraws the NOTE lot to the escrow in a second `submit` in the same transaction. Blend moves the residual escrow debt to the backstop (`contracts/covered-escrow/src/lib.rs:619-666`, `contracts/cover/src/lib.rs:443-491`). The net cash spent is `b = cover_bid`. If `b - usable > max_topup` the call fails `TopupTooLow`; otherwise the escrow refunds or pulls the exact difference from the caller, so the caller pays `max(0, b - usable)`. The escrow burns the withdrawn NOTE, attempts to pool orphans, and settles. The buyer's cost is `min(b, cash, buyer_cap)` (at most `usable`), the rest of the reserve stays in the escrow for `claim`, and any part of `b` above `usable` is the caller's top-up. Tests: `decayed_bid_partial_fill_settles_through_bad_debt`, `bad_debt_settle_pulls_topup_before_filling_a_bid_above_cash` (`gates/src/attacks.rs`), `zero_bid_reaches_zero_at_block_400` (`gates/src/pool_status.rs`).
- Any reserve not used stays in the escrow. On `claim` the buyer receives the cash and GATED not backing orphaned NOTE (`contracts/covered-escrow/src/lib.rs:742-772`).
- In `repay(max_amount)`, the reserve is not touched. The borrower pays the debt, and the escrow tries to return the full reserve to the buyer (`contracts/covered-escrow/src/lib.rs:523-529`). If that transfer fails (for example, the buyer's trustline limit is zero), the escrow emits `cash_held` and keeps the reserve; `claim` retries it (`buyer_cannot_block_repay_by_refusing_reserve`).

The tests `settle_with_topup_covers_accrued_interest` and `settle_with_topup_too_low_fails_cleanly` (`gates/src/covered.rs`) show the shortfall path: they post 2,000 GATED and borrow the full 1,000 USDC reserve; after 10,000 blocks the debt exceeds the 1,000 USDC reserve, so settling requires a top-up equal to the shortfall, and a `max_topup` one stroop below it fails with `TopupTooLow` leaving the loan `Open`.

## What the buyer earns and risks

### Earnings

- **Repay:** the buyer gets exactly the reserve back and no GATED. Net earnings are zero. `open_then_borrower_repays_gets_gated_back_buyer_gets_reserve` asserts the buyer's USDC balance returns to the full reserve and the borrower receives the GATED.
- **Settle:** the buyer gives up the part of the reserve used to repay the Blend debt and receives the GATED not backing orphaned NOTE, plus any unused reserve. Let `d` be the Blend debt at settlement, `R` the reserve, `C` the GATED posted, `s` the NOTE seized by liquidation fillers (orphaned NOTE; `s = 0` if there was no fill), and `min(C, s)` the GATED moved to the shared pool. Then for an ordinary settle:
  - On the ordinary settlement path, with no qualifying cover fill: `buyer_cost = min(d, buyer_cap)`, USDC left for the buyer: `refund = R - buyer_cost`, and caller top-up: `caller_topup = max(0, d - buyer_cap)`, where `buyer_cap = min(R, R * kept / C)` and `kept` is the remaining NOTE collateral in underlying units rounded up. With an intact reserve (`kept = C`, `buyer_cap = R`) these reduce to `buyer_cost = min(d, R)`, `refund = R - min(d, R)` and `caller_topup = max(0, d - R)`.
  - GATED for the buyer: `C - min(C, s)` (in the normal case without a clawback, `C - s`).
  - In the decayed-bid bad-debt path, the buyer's cost is `min(b, cash, buyer_cap)` where `b` is the cover's net fill bid, `buyer_cap = R * kept / C`, and `kept = C - s`; any part of `b` above `usable = min(cash, buyer_cap)` is paid by the settle caller as a top-up, capped by `max_topup`, and pulled before the fill. The buyer still receives `kept` GATED (for example 4.2925022 USDC for 10 GATED in `decayed_bid_partial_fill_settles_through_bad_debt`, while the backstop absorbs the residual debt; and 841.5 USDC for 990 GATED plus a 9.0785685 USDC caller top-up in `bad_debt_settle_pulls_topup_before_filling_a_bid_above_cash`).
  - For a qualifying bad-debt fill from auction block 400 the bid `b` is zero. The cover fills the remaining lot alone, the buyer pays nothing for `kept`, and the backstop carries the whole residual debt (`zero_bid_reaches_zero_at_block_400`, `gates/src/pool_status.rs`: buyer pays 425,001 stroops at elapsed 399 and zero at 400 and 401, with backstop liability 4,292,500,000 dTokens, debt accounting units, not a realized cash loss; that test does not record a conversion rate).
  - With `C = 1000`, `d = 850`, `R = 1000`, `s = 0`, the buyer spends 850 USDC and receives 1,000 GATED. At the mock oracle mark of 0.90 that GATED is valued at 900 USDC, an arithmetic margin of 50 USDC. That is a paper valuation before risk, expenses (including the opportunity cost of idle reserve), and the borrower's choice to repay; it is not a guaranteed return, and the value depends on the price of GATED at claim time. On repayment the buyer earns nothing and the 50 USDC margin never arises.
- No fee flows to any contract in the repo: there is no fee, spread, origination fee, or performance fee parameter in `cover`, `covered-escrow`, `note`, `pool-governor`, `title-desk` or `title-escrow`.

### Risks

- **Borrower default or settlement.** If the borrower does not repay and the loan is settled, the buyer's reserve is spent on the debt (capped at the buyer's fair share in the bad-debt path) and the buyer holds GATED. If GATED is worth less than what the buyer paid, the buyer loses the difference.
- **Liquidation.** An outsider who fills a liquidation auction takes `s` NOTE and a matching USDC debt. The buyer gets only `C - min(C, s)` GATED. The `min(C, s)` GATED that back the orphaned NOTE go to the cover's shared redemption pool for the orphaned-NOTE holder. On an ordinary settle the buyer still receives `R - buyer_cost` USDC, where `buyer_cost = min(d, buyer_cap)`; in the decayed-bid bad-debt path the buyer pays only `min(b, cash, buyer_cap)` and the backstop absorbs the residual escrow debt.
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

Steps in code: borrower transfers `max_amount` USDC to the escrow; a live auction is cleared first (`clear_auction`, `contracts/covered-escrow/src/lib.rs:268-289`: on an active pool the normal delete request is kept, on ice or frozen the cover fills a whole-bid auction up to block 200, `AuctionDecaying` waits for 201-499, and `del_auction` clears it at 500+); the pool is asked only for the requests it needs: `Repay` (if debt > 0), `DeleteLiquidationAuction` (if an auction is still live), and `WithdrawCollateral` (if NOTE collateral remains) (`contracts/covered-escrow/src/lib.rs:463-546`). The escrow burns only the NOTE it withdrew in this call, calls `pool_orphans` to move `min(GATED held, orphans)` to the cover, refunds `escrow cash - R` to the borrower, tries to transfer `R` to the buyer (emitting `CashHeld` on failure), and tries to return the GATED above orphan backing to the borrower. If delivery fails, it emits `borrower_gated_held` and reserves that amount for the borrower's `withdraw_gated()` call, which emits `gated_withdrawn` once delivery succeeds (`contracts/covered-escrow/src/lib.rs:531-568`). Tests: `open_then_borrower_repays_gets_gated_back_buyer_gets_reserve`, `repay_clears_live_auction_and_returns_gated`, `repay_max_amount_absorbs_accrued_interest`, `buyer_cannot_block_repay_by_refusing_reserve`, `foreign_note_cannot_lock_settlement`, `on_ice_with_live_auction_still_repays`, `frozen_with_live_auction_still_repays_one_block_in`, `on_ice_decayed_auction_repay_waits_until_stale`, `same_ledger_auction_repay_succeeds_active_and_waits_one_ledger_on_ice_or_frozen`, `partial_percent_auction_repay_needs_a_one_stroop_margin`, and `repay_and_claim` in the full-liquidation tests.

A repay of a loan whose debt was fully cleared by liquidation works the same way: `max_amount >= 0` passes, no Pool `Repay` request is sent, and the borrower's transferred USDC is refunded in full (`full_liquidation_fill_still_settles`).

### 2. Settle by the borrower (any time while `Open`)

`escrow.settle(borrower, max_topup)` is allowed at any time when the caller is the borrower, before maturity and without an auction.

| Party | Pays | Receives |
|---|---|---|
| Borrower | up to `max(0, d - usable)` USDC as a top-up (none when the reserve covers the debt) | keeps the USDC borrowed in `open` less any top-up; no GATED and no refund of the reserve |
| Buyer | nothing at settlement | on `claim`: the remaining escrow cash (`R - buyer_cost` where `buyer_cost = min(d, buyer_cap)` on an ordinary settle; with an intact reserve and `d <= R` this is `R - d`) and the GATED `C - min(C, s)` |
| Pool | — | `d` USDC; NOTE collateral returned and burned |
| Orphaned-NOTE holder | — | claim on `min(C, s)` GATED in the shared pool |

The borrower receives nothing from the escrow at settlement; every remaining asset waits for the buyer's `claim`. Test: `settle_with_topup_covers_accrued_interest` (the borrower's balance falls by the shortfall, the escrow cash ends at zero, and the GATED stays in the escrow).

### 3. Settle by a stranger after maturity or while an auction is live

Same code path and same money movements as borrower settle. A caller who is not the borrower fails with `NotSettleable` while the loan is healthy and before maturity (`stranger_cannot_force_healthy_exit`). After maturity or while a liquidation auction is live (tested after maturity in `full_liquidation_fill_still_settles` and `zero_debt_with_collateral_still_settles`, and during a live auction in `open_then_settle_with_live_auction_buyer_claims_gated`, `decayed_bid_partial_fill_settles_through_bad_debt`, `on_ice_with_live_auction_still_settles`, `frozen_with_live_auction_still_settles`), anyone may call. For ordinary exits while the pool is on ice or frozen, a live auction is cleared in the measured phases: up to block 200 the cover fills at the whole bid and the full debt is paid, 201-499 the call fails `AuctionDecaying` and waits, 500 and after `del_auction` clears it and the full debt is paid; an active pool takes the normal delete path at every boundary (`active_auction_boundaries_repay_and_settle`, `on_ice_auction_boundaries_repay_and_settle`, `frozen_auction_boundaries_repay_and_settle`).

| Party | Pays | Receives |
|---|---|---|
| Stranger caller | any top-up above the reserve or above the buyer's fair share (nothing unless the escrow is short) | nothing from any contract path |
| Borrower | the shortfall, if the stranger does not pay it | nothing |
| Buyer | nothing | on `claim`: remaining escrow cash and `C - min(C, s)` GATED |

The code defines no fee or reimbursement for calling `settle`. A stranger who tops up a shortfall has no on-chain claim on the GATED or on any repayment.

### 4. Liquidation (partial, full and decayed-bid partial)

When Blend marks the position unhealthy (`set_note_price(0_9000000)` followed by `start_note_liquidation` in the tests), a liquidation auction opens. Once the auction is live, the borrower or anyone may `settle`; alternatively, after the auction delay, a filler can call Blend's `FillUserLiquidation` via `pool.submit`. In the tests that call `jump_blocks(300)` after `start_note_liquidation`, Blend's auction block is one ledger ahead of creation, so the fill occurs at 299 elapsed auction ledgers; tests that align to `auction.block + delta` (in `gates/src/pool_status.rs`) use the stated elapsed delta exactly.

- The filler is not authorized on GATED and not registered with NOTE, so it cannot withdraw the seized NOTE (`outsider_fill_cannot_take_note_or_gated`, `unauthorized_outsider_cannot_register_or_withdraw_note`).
- The fill gives the filler part or all of the NOTE collateral and a matching part of the loan's USDC debt (`outsider_debt > 0`, asserted in `orphaned_note_redeems_from_shared_pool`; the tests do not pin the exact split). The filler repays that USDC debt in full before withdrawing the NOTE (`liquidator_withdraws_note`). A liquidation fill does not eliminate the debt: it moves the matching debt to the filler, and any residual escrow debt can move to Blend's backstop on a full or qualifying decayed fill.
- Orphaned NOTE stays counted at the cover until it is synced into the shared pool. Anyone may call `escrow.sync_orphans()` while the loan is `Open` or `Settled` (`contracts/covered-escrow/src/lib.rs:447-454`), and `repay` and `settle` call the same logic after burning their own NOTE (`331-344`). The escrow computes `orphans = outstanding - own NOTE collateral` rounded up, tries to transfer `min(GATED held, orphans)` to the cover (excluding GATED reserved for the borrower), and calls `pool_orphans` if that transfer succeeds or the backing is zero; the cover recomputes `orphans` from Blend's position itself and adds `orphans` to `pooled_notes` and the moved GATED to `pooled_gated` (`contracts/cover/src/lib.rs:414-433`). If a positive GATED transfer fails, explicit `sync_orphans` returns `SyncBlocked` (9). `repay` and `settle` tolerate that failure and leave orphans outstanding until a later sync succeeds (`settle_succeeds_with_escrow_deauthorized`, `repay_succeeds_with_cover_deauthorized`).
- To redeem, the issuer must authorize the filler on GATED, the cover must register it with `register_redeemer`, the filler withdraws the NOTE from the pool, and starts redemption with `request_redeem(holder, amount, min_payout)` (`contracts/cover/src/lib.rs:519-558`). Redemption is two-step with a 17,280-ledger delay; see section 5 below.
- The auction lot is in bTokens and equals the escrow's Blend collateral; NOTE's `b_rate` stays one (`SCALAR_12`) because a zero-`l_factor` reserve cannot borrow and Blend rejects lowering a listed `l_factor` back to zero (#1202). Tests: `note_b_rate_stays_one_with_zero_l_factor`, `listed_note_l_factor_cannot_return_to_zero`, `auction_lot_matches_escrow_b_token_collateral`.

**Partial fill** (50% fill at 0.90 after 300 ledgers, 299 elapsed auction ledgers, in `outsider_fill_cannot_take_note_or_gated`). Let `s` be the NOTE seized (tested as `s > 0`; `s = C - withdrawn NOTE burned`) and `d` the escrow's remaining USDC debt after the fill (850 minus the debt the filler took on, plus any accrued interest). If no clawback occurs:

| Party | Pays | Receives |
|---|---|---|
| Filler | its assumed USDC debt to Blend | `s` GATED after redeeming its `s` NOTE (1:1 without clawback) |
| Buyer | nothing | on `claim`: `R - buyer_cost` USDC (with `buyer_cost = min(d, buyer_cap)` on the ordinary path) and `C - min(C, s)` GATED |
| Borrower | `d` on repay, or the top-up on settle | on repay, `C - min(C, s)` GATED; on settle, nothing |
| Shared pool | — | temporarily holds `min(C, s)` GATED until the filler completes redemption |

The tests do not define `s` for a given fill; Blend's auction math sets it. `outsider_fill_cannot_take_note_or_gated` asserts `s > 0`, `pooled_notes == s`, `pooled_gated == s`, and the buyer's GATED is `C - s`.

**Full fill** (100% fill at 0.90 after 300 ledgers, 299 elapsed auction ledgers, in `full_liquidation_fill_still_settles`). The escrow's Blend position ends with no liabilities and no collateral, and Blend moves unpaid debt to the backstop (asserted `backstop_debt > 0`). So `s = 1000`, `d = 0`:

| Party | Pays | Receives |
|---|---|---|
| Filler | its assumed USDC debt to Blend | 1,000 GATED after redeeming 1,000 NOTE (no clawback) |
| Buyer | nothing | on `claim`: 1,000 USDC (full reserve) and 0 GATED |
| Borrower | nothing on settle; on repay, the transferred `max_amount` is refunded in full | keeps the 850 USDC borrowed; 0 GATED from the loan |
| Backstop | — | carries the unpaid debt Blend moved to it |

A 100% fill at 0.85 after 150 blocks clears the escrow's debt but leaves some collateral in the escrow (`zero_debt_with_collateral_still_settles`); the split there is again set by Blend.

**Decayed-bid partial fill** (`decayed_bid_partial_fill_settles_through_bad_debt`). Setup: `C = 1,000 GATED`, loan `850 USDC`, `R = 1,000 USDC`; price 0.90, auction opens, and the test advances 300 ledgers after creation. Blend sets a new auction's block one ledger ahead, so that is **299 elapsed auction ledgers** (the historical partial-fill example). A first filler fills 99%. That leaves `kept = 10 GATED` (1% of the collateral, `10 * SCALAR_7`) and escrow debt `remaining_debt = 4_250_427_129` stroops (`425.0427129 USDC`). `buyer_cap = R * kept / C = 10 USDC`. The backstop liability is 0 before the settle. A stranger calls `settle(stranger, 0)`:

1. `bad_debt_fill` is true (the auction lot is all the NOTE left, `kept < C`, `debt > buyer_cap`). The escrow computes `available = 1,000 USDC`, `usable = min(available, buyer_cap) = 10 USDC`, estimates the decayed bid at 299 elapsed auction ledgers and takes no top-up. It sends the cover `offer = 1,000 USDC` and calls `cover.fill_auction(escrow, offer)`. The cover fills the remaining 10 NOTE auction lot from its own Blend position in the same `submit` that repays the bid of `42_925_022` stroops (`4.2925022 USDC`); Blend returns the unused `995.7074978 USDC` repayment to the escrow, and the cover withdraws the 10 NOTE lot to the escrow in a second `submit`. Net cash spent is `cover_bid = 4.2925022 USDC`.
2. `cover_bid` is below `usable` (10 USDC), so the stranger's top-up is 0.
3. The escrow burns the 10 NOTE, then `pool_orphans` moves the `990` GATED backing the first filler's 990 orphaned NOTE to the cover (`pooled_notes = 990`, `pooled_gated = 990`) and marks the loan `Settled`. Blend moves the residual escrow debt to the backstop: the test asserts the backstop's liability rises from `0` to `4_207_500_000` dTokens (debt accounting units; at the test's reserve `d_rate` this converts to about `420.7502 USDC`, equal to the pre-settle debt `425.0427129` less the `4.2925022` cover bid with rounding). That is an accounting liability carried by the backstop, not a realized cash loss.
4. The buyer claims `9_957_074_978` stroops (`995.7074978 USDC`, `RESERVE - 42_925_022`) and the `10 GATED` kept lot. The buyer's net cost is `4.2925022 USDC` for 10 GATED.
5. The first filler still holds 990 NOTE, repays its Blend debt, withdraws the 990 NOTE and redeems 990 GATED 1:1 from the pool (`liquidator_repays_withdraws_and_redeems`).

**Bad-debt top-up before the fill** (`bad_debt_settle_pulls_topup_before_filling_a_bid_above_cash`): `C = 1,000 GATED`, reserve and borrow both `850 USDC`, and after 300,000 blocks the debt exceeds the reserve. At auction elapsed 200 a first filler fills 1%, leaving `kept = 990 GATED` as the escrow's whole NOTE collateral; the remaining debt is `8_505_785_685` stroops (`850.5785685 USDC`), `buyer_cap = 850 * 990 / 1,000 = 841.5 USDC` (`8_415_000_000`), and the shortfall above `usable = 841.5 USDC` is `9.0785685 USDC` (`90_785_685`). The escrow pulls that top-up from the caller before the fill; a `max_topup` one stroop below it fails `TopupTooLow` leaving the loan `Open` and the auction live. With enough `max_topup` the fill settles: the stranger starts with `10 USDC` (`100_000_000` stroops), contributes `9.0785685 USDC`, and is left with `0.9214315 USDC`; the buyer claims `reserve - buyer_cap = 8.5 USDC` and `990 GATED`, the escrow's Blend position and auction are empty, and the borrower keeps the borrowed USDC.

**Zero-bid fill from block 400** (`zero_bid_reaches_zero_at_block_400`, `zero_bid_partial_fill_settles`, `gates/src/pool_status.rs`): after a 99% fill at elapsed 300, the remaining 1% lot's bid is `425,001` stroops at elapsed 399 and exactly zero at elapsed 400 and 401. From 400 the cover fills alone without a repayment request; the buyer pays nothing for the kept 10 GATED (claiming the full `RESERVE`), and the backstop takes the whole residual debt (`4_292_500_000` dTokens at 400/401 vs `4_292_075_000` at 399; debt accounting units, not a realized cash loss; the test does not record a conversion rate). A stale partly filled auction can be deleted by anyone at elapsed 500; a new auction of the kept NOTE then decays to zero and settles the same way (`stale_partial_auction_deleted_then_new_auction_settles`).

**Mixed early and late fills** (`early_then_late_partial_fills_do_not_settle_over_live_debt`, `gates/src/pool_status.rs`): an outside filler takes 50% at 100 ledgers after creation (equivalent to elapsed auction ledger 99) and 99% of the rest at 360 ledgers after creation (equivalent to elapsed auction ledger 359), leaving only a remainder of the escrow's NOTE in the auction (not all the escrow's NOTE). Because `lot_is_all` is false, `settle` does not take the bad-debt fill and fails `TopupTooLow` with the loan still `Open` and live Blend debt; after the auction is stale it is deleted, a new auction of all the kept NOTE is started, decays to zero, and the stranger settles with the backstop absorbing the residual debt.

| Party | Pays | Receives |
|---|---|---|
| First filler | its assumed USDC debt to Blend (on its 99% fill) | 990 GATED after redeeming 990 NOTE (no clawback) |
| Cover | temporarily carries the `4.2925022 USDC` scaled bid and the 10 NOTE lot; repaid by the escrow | — |
| Buyer | `4.2925022 USDC` from the reserve (the cover bid, below its 10 USDC cap) | `995.7074978 USDC` back on `claim` and `10 GATED` |
| Stranger settler | 0 top-up | 0 |
| Backstop | — | carries `4_207_500_000` dTokens of residual debt (debt accounting units, about 420.7502 USDC at the test's conversion) |

### 5. Shared redemption pool and two-step redemption

`request_redeem(holder, amount, min_payout)` (`contracts/cover/src/lib.rs:519-558`):

- `amount <= 0 || min_payout < 0` fails `InvalidAmount`; the holder must authorize.
- A holder with a pending request fails `RedeemPending`.
- `amount > pooled_notes - pending` fails `ExceedsOutstanding`; pending requests are capped at the unrequested part of the pool.
- The cover burns `amount` NOTE from the holder immediately, adds `amount` to `PendingNotes`, stores `{amount, min_payout, ready_ledger = sequence + 17280}` (`DAY_IN_LEDGERS` is 17,280 at line 45), and publishes `RedeemRequested` (topic `redeem_requested`, holder topic, data `amount`, `min_payout`, `ready_ledger`) (`contracts/cover/src/lib.rs:107-115`, `552-558`). Test: `redeem_stranger_cannot_burn_holders_note` (stranger cannot request for another holder).

`complete_redeem(holder)` (`contracts/cover/src/lib.rs:592-629`) may be called by anyone after `ready_ledger`:

- No request fails `NoRedeemRequest`; before `ready_ledger` fails `RedeemTooEarly`; `request.amount > pooled_notes` fails `ExceedsOutstanding`.
- `payout = floor(amount * pooled_gated / pooled_notes)`, where `pooled_gated = min(stored PooledGated, cover's live GATED balance)` (`available_pooled_gated`, `227-235`).
- `payout < min_payout` fails `PayoutBelowMin`; `payout == 0` fails `ZeroPayout`. Both revert the completion and leave the request pending.
- Otherwise the request is removed, `PendingNotes` and `PooledNotes` fall by `amount`, `PooledGated` falls by `payout`, `payout` GATED is transferred to `holder`, and `RedeemCompleted` is published (topic `redeem_completed`, holder topic, data `payout`) (`contracts/cover/src/lib.rs:117-123`, `628`).

Only the holder can call `cancel_redeem(holder)`. It removes the pending request, reduces `PendingNotes` by the request amount, and mints the same amount of NOTE back to the holder without changing the pool totals. It emits `redeem_cancelled` with the holder topic and NOTE amount. A new request starts a fresh delay (`contracts/cover/src/lib.rs:564-586`).

The rate uses the pool totals at completion and includes only orphans that have been synced. The delay allows impaired loans to synchronize. Completion uses the backing and orphan totals already synchronized. An independent caller can complete a ready redemption before other losses enter the pool. **A payout estimate is not a guarantee:** the final payment depends on synchronized backing, the available GATED balance the cover actually holds at completion, and the holder's `min_payout`. A request can stay pending if backing is not synchronized or the rate falls below the minimum. Tests: `redeem_delay_and_min_payout` (too early at `REDEEM_DELAY - 1`, completes at `REDEEM_DELAY`, below `min_payout` reverts and stays pending, second request fails `RedeemPending`, further cover clawback still leaves payout below minimum), `redeem_zero_payout_reverts_and_stranger_can_complete_for_holder` (zero GATED gives `ZeroPayout`; a stranger with no auth can complete another holder's request and only the holder is paid), `open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata` (pending cap and delay), `rounding_never_overpays`, `orphaned_note_redeems_from_shared_pool` (failed GATED transfer on completion reverts and leaves the request pending), `redeem_request_and_completion_emit_events` (both events with exact topics and data).

**Pooled custody.** The cover holds the shared redemption pool's GATED in one market-wide custody balance, not in per-loan buckets. The pool backs all synced orphaned NOTE; borrowers' and buyers' per-loan assets stay in their own escrow. A clawback from the cover's pooled GATED lowers the rate immediately, while a clawback on an escrow or open loan enters the shared rate only after that loan's orphans are successfully synced. Until sync, that loss is not part of the shared rate. **Residual NOTE exposure:** a liquidation filler can hold a seized NOTE position and use it as Blend collateral to borrow other assets while NOTE's `c_factor` is 0.90 (see README known limits and SECURITY.md); `l_factor` zero only stops the NOTE reserve being borrowed out of the pool.

### 6. Clawback

Clawback is an issuer action on the GATED Stellar Asset Contract, not a Perihelion entry point. It can hit an open escrow before liquidation, reduce the GATED a settled loan moves into the shared pool, or take GATED directly from the cover's pool.

**Before any liquidation** (`clawback_on_one_loan_is_isolated`): the issuer claws back loan A's 1,000 GATED. The escrow holds 0 GATED while its outstanding NOTE is still 1,000, and the cover refuses to mint more NOTE for it (`InsufficientBacking`). On settlement the buyer's reserve pays the debt; the buyer receives `R - debt_a` USDC and 0 GATED. Loans B and C settle and repay normally.

**From an escrow after full fills, shared pro rata** (`clawback_loss_is_shared_pro_rata`): two loans each posted 1,000 GATED, each fully filled (1,000 NOTE seized per loan), and the issuer claws back 1,000 GATED from loan A before settlement. Both settle:

- `pooled_notes = 2,000`, `pooled_gated = 1,000`.
- Each filler holds 1,000 NOTE and requests/redeems; after the delay each gets `floor(1,000 * 1,000 / 2,000) = 500` GATED.
- Each filler loses 500 GATED against the 1,000 its NOTE was minted for; the loss from loan A is shared equally because both loans' orphaned NOTE entered one pool.

**From the cover after settlement, shared pro rata** (`cover_clawback_loss_is_shared_pro_rata`): two loans each fully filled and settled give `pooled_notes = 2,000`, `pooled_gated = 2,000`. The issuer claws back 1,000 GATED from the cover, so the cover holds 1,000 and `pooled_gated()` returns `min(2,000, 1,000) = 1,000`. Each filler's 1,000 NOTE redeems for 500 GATED. A later healthy loan that settles into the now-empty pool joins at par (1,000 NOTE redeems 1,000 GATED) and is not diluted by the earlier clawback.

**Sync during the redemption delay** (`open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata`): loan B is settled with 1,000 pooled NOTE/GATED; loan A is still `Open`, is clawed back 1,000 GATED, and has not been synced. B's holder requests 1,000 NOTE while the pool still shows only B's backing (1,000/1,000). Before B's delay finishes, `sync_orphans` on A adds 1,000 orphaned NOTE and 0 GATED, making the pool 2,000 NOTE / 1,000 GATED. B's completion pays 500, not 1,000; A's later redemption pays 500. In this test the delay allows the impaired loan to synchronize before completion.

**Rounding** (`rounding_never_overpays`): with 1 stroop clawed back from a full fill, `pooled_notes = 1,000 GATED` and `pooled_gated = 1,000 GATED - 1 stroop`. Every `complete_redeem` pays `floor(amount * pooled_gated / pooled_notes)`. After 100 redemptions of 1,000,000 stroops, the remaining pool still equals the exact arithmetic remainder; the final redemption of all remaining NOTE empties `pooled_gated`, and the total paid never exceeds what the pool held. The dust stays in the pool until the last NOTE is redeemed.

**Failed transfer** (`orphaned_note_redeems_from_shared_pool`): because `request_redeem` burns the NOTE immediately, the NOTE is already gone when completion runs. If the holder's GATED authorization is revoked, `complete_redeem` reverts, the request stays pending, the pool totals are unchanged, and completion succeeds once the issuer re-authorizes the holder. In the earlier single-step design the whole redeem reverted; now the request survives the failed transfer.

**Who bears the loss:** orphaned-NOTE holders, pro rata through the single market-wide pool, whether the clawback hits an escrow or the cover. Other loans' borrowers and buyers are not affected by a clawback on another loan; the buyer of a clawed escrow loses the GATED but keeps the remaining cash (`R - buyer_cost` with `buyer_cost = min(d, buyer_cap)` in an ordinary settle).

### 7. Cancel

`escrow.cancel()` works only in `Funded` (before `open`) and only for the buyer (`buyer_can_cancel_funded_escrow`).

| Party | Pays | Receives |
|---|---|---|
| Buyer | nothing | the full reserve `R` in USDC |
| Borrower | nothing | — (its GATED never moved) |

The status becomes `Settled`, so a later `open` fails with `WrongState` and `claim` fails with `NothingToClaim`. `cancel` on an `Open` loan fails with `WrongState`. There is no fee and no interest because no loan was opened.

### 8. Settlement without GATED authorization

`settle` and `repay` can close the loan while the escrow or cover is deauthorized. Both tolerate the blocked transfer of orphan backing. Explicit `sync_orphans` returns `SyncBlocked` (9) while a positive GATED transfer is blocked, leaving the backing reserved in the escrow. Once authorization is restored, anyone can sync it into the pool (`contracts/covered-escrow/src/lib.rs:331-344`, `447-454`).

- With the cover deauthorized (`settle_succeeds_with_cover_deauthorized`): settle succeeds, buyer's `claim` gets `C - orphans` GATED and the escrow keeps `orphans` GATED; after re-authorization `sync_orphans` moves them to the cover.
- With the escrow deauthorized (`settle_succeeds_with_escrow_deauthorized`): settle succeeds, `claim` delivers the buyer's cash (`7_853_748_925` stroops in the test) and no GATED while the whole `C` stays in the escrow; after reauthorization and sync, the cover receives `orphans` and the escrow retains `C - orphans` for the buyer's claim.
- Repay with the cover deauthorized (`repay_succeeds_with_cover_deauthorized`): repay succeeds, borrower receives `C - orphans` GATED, escrow keeps `orphans` until sync after re-authorization, and the buyer gets the full reserve.
- Repay with the escrow deauthorized (`repay_succeeds_with_escrow_deauthorized`, `gates/src/covered.rs`): repay still closes the loan. The escrow holds the borrower's excess GATED separately for `withdraw_gated()` and excludes it from buyer claims and later orphan syncs. After partial clawback the borrower can withdraw the lesser of the entitlement and the live balance, with the unpaid remainder still owed. This gives surviving GATED to the borrower before orphan backing (`partial_clawback_withdraw_before_orphan_sync`, `partial_clawback_sync_before_withdraw`).

### 9. Dealer cash exit (experimental, priority 44)

The experimental `contracts/dealer-exit` crate lets an issuer-approved dealer buy a liquidation bidder's Blend position for USDC without the bidder ever holding NOTE or GATED. It is a separate crate; no frozen contract interface or wasm fixture changes. Local experiment only. Dealer-exit has not been deployed to testnet or mainnet. No keeper or web integration is included. Tests are in `gates/src/dealer.rs`.

**Composition under Blend's real auth model.** The bidder's Blend position holds seized NOTE collateral, the bidder's own USDC collateral, and the USDC debt assumed in the fill. Blend's `submit(from, spender, to, requests)` has one withdrawal destination, so the unwind needs two submits:

1. `submit(from = bidder, spender = dealer/contract, to = dealer, [Repay USDC debt, WithdrawCollateral NOTE])`. The bidder authorizes the position operation; the dealer (or the dealer-exit contract, which pre-authorizes the pool pull) pays the debt as `spender`; the NOTE is withdrawn directly from the pool to the dealer. The bidder receives no NOTE.
2. `submit(from = bidder, spender = ..., to = bidder, [WithdrawCollateral USDC])`. The bidder's own USDC collateral is returned to the bidder.

NOTE transfers only from the pool to a holder the cover has registered. `cover.register_redeemer(dealer)` requires the dealer's auth and GATED authorization from the issuer; an authorized but unregistered dealer makes the NOTE withdrawal revert with `NoteError::NotAllowed` and the whole execution is atomic. The unregistered-dealer rejection and rollback are asserted in `unauthorized_dealer_is_rejected_at_quote_execution_and_withdrawal` (`gates/src/dealer.rs:816–929`); the successful composition is `composition_bidder_position_unwinds_to_registered_dealer_under_real_auth`.

**Quote and execution.** A dealer deposits USDC capacity (`deposit`), and `create_quote(dealer, bidder, price, min_proceeds, expires_at)` records a finite quote; the dealer must be authorized on GATED. `execute(quote_id)` is called by the bidder before `expires_at` and checks, in order, that the quote is open, the dealer is still authorized, capacity covers `price`, and the bidder has NOTE collateral. It computes `debt = ceil(d_tokens * d_rate / 1e12)`, requires `price >= debt` and `net = price - debt >= min_proceeds`, spends `debt` from the dealer's capacity to repay Blend, transfers `net` USDC to the bidder, withdraws the bidder's own USDC collateral to the bidder, and delivers the seized NOTE to the dealer. Tests: `happy_path_quote_repays_debt_delivers_note_and_pays_bidder`, `expired_quote_is_rejected_without_moving_funds`, `proceeds_below_minimum_are_rejected_and_exact_minimum_executes`, `insufficient_dealer_capacity_is_rejected_and_topping_up_executes`, `unauthorized_dealer_is_rejected_at_quote_execution_and_withdrawal`, `executed_quote_cannot_be_replayed_and_redemption_cannot_repeat`.

**Redemption, delayed delivery and impairment.** The dealer calls `request_redemption(quote_id, min_payout)` (authorized by the dealer), which calls `cover.request_redeem(dealer, note_amount, min_payout)` and burns the delivered NOTE. `complete_redemption(quote_id)` is permissionless and calls `cover.complete_redeem(dealer)`, recording the GATED actually paid to the dealer as `payout`. Before the cover's 17,280-ledger delay, completion reverts `RedeemTooEarly` and the request stays pending. Completion requires a positive payout meeting `min_payout`; if the pro-rata payout is below `min_payout` or zero, completion reverts (`PayoutBelowMin` or `ZeroPayout`) and the request remains pending (`contracts/cover/src/lib.rs:609–616`). If the issuer claws back pooled GATED during the delay, the dealer receives the pro-rata impaired payout and the bidder's already-paid USDC proceeds do not change. Test: `impaired_pool_reduces_dealer_redemption_but_not_bidder_proceeds`.

**Measured example** (`C = 1,000`, borrow `850`, reserve `1,000`, full fill at 0.90 after 300 blocks, quote `price = 900`, `min_proceeds = 400`): bidder debt `4,292,502,150` stroops (`429.2502150` USDC); dealer net to bidder `4,707,497,850` stroops (`470.7497850` USDC); bidder's own USDC collateral recovered `10,000,000,037` stroops (`1,000.0000037` USDC); bidder final USDC `24,707,497,887` stroops (`2,470.7497887` USDC), 0 NOTE, 0 GATED and never authorized. The dealer pays 900 USDC total, holds 1,000 NOTE after execution, and redeems 1,000 GATED after the delay; with a 200 GATED clawback from the cover during the delay, the dealer redeems 800 GATED while the bidder's `24,707,497,887` stroops are unchanged.

A protocol revision could add a cover getter for redeemer registration so the quote can reject an unregistered dealer before touching Blend, and a cover entry point that requests redemption for the dealer inside the exit transaction; neither is needed for the tested composition.

## Worked example with the test numbers

Setup used by the main attack and covered-loan tests: `C = 1,000 GATED`, loan `= 850 USDC`, `R = 1,000 USDC`; the NOTE price is moved to `0.90` (`set_note_price(0_9000000)`). `d` is Blend's reported USDC debt (`ceil(d_tokens * d_rate / 1e12)`). At a constant `d_rate`, `d = 850` before interest accrues; the tests assert only that `d` rises above the reserve after 10,000 blocks (in the full-borrow top-up tests), not a fixed figure.

**Open:** buyer `-1,000 USDC`; escrow `+1,000 USDC`. Borrower `-1,000 GATED`; escrow `+1,000 GATED`. Cover mints `1,000 NOTE` to the escrow; the escrow supplies `1,000 NOTE` to Blend; Blend sends `850 USDC` to the borrower.

| Exit | Buyer pays | Buyer receives | Buyer net | Borrower | Orphaned-NOTE holder |
|---|---|---|---|---|---|
| **Repay**, no fill, `d = 850` | 0 | 1,000 USDC (or held with `cash_held`, later `claim`) | 0 USDC, 0 GATED | pays 850 (refunded if more sent), gets 1,000 GATED | — |
| **Repay**, after interest, `d > 850` | 0 | 1,000 USDC | 0 USDC, 0 GATED | pays `d`, gets 1,000 GATED | — |
| **Settle** by borrower, no fill, `d = 850` | reserve spends 850 | 150 USDC + 1,000 GATED | net 850 USDC for 1,000 GATED (worth 900 at 0.90) | keeps 850 borrowed, keeps 0 GATED | — |
| **Stranger settle** after maturity, `d = 850` | Reserve spends 850 USDC | 150 USDC + 1,000 GATED | net 850 USDC for 1,000 GATED | keeps 850 borrowed, 0 GATED | stranger pays 0 and receives 0 |
| **Settle** with `d = 1,040 > R` | reserve spends 1,000; caller tops up 40 | 0 USDC + 1,000 GATED | net 1,000 USDC for 1,000 GATED (worth 900 at 0.90) | pays 40 if borrower calls; keeps 850 borrowed | caller (if stranger) is not repaid |
| **Full liquidation** (`s = 1,000`, escrow `d = 0`), then settle | 0 | 1,000 USDC + 0 GATED | 0 | keeps 850 borrowed, 0 GATED | filler repays its assumed debt, redeems 1,000 NOTE for 1,000 GATED |
| **Partial liquidation** (`s > 0`, remaining escrow debt `d <= 1,000`), then settle on the ordinary settlement path with no qualifying cover fill | reserve spends `min(d, buyer_cap)` where `buyer_cap = min(1,000, 1,000 * (1,000 - s) / 1,000)`; if `d > buyer_cap` the caller tops up `d - buyer_cap` | `1,000 - spent` USDC + `1,000 - s` GATED | net `min(d, buyer_cap)` USDC for `1,000 - s` GATED; caller pays any excess with no on-chain claim | keeps 850 borrowed, 0 GATED | filler repays its debt, redeems `s` NOTE for `s` GATED (no clawback) |
| **Partial liquidation cap example** (ordinary settlement path, no qualifying cover fill; `R = 1,000`, `d = 600`, half collateral remaining: `s = 500`, `kept = 500`) | reserve spends 500; caller provides 100 | 500 USDC + 500 GATED | net 500 USDC for 500 GATED; caller has no on-chain claim | keeps 850 borrowed, 0 GATED | filler redeems 500 NOTE for 500 GATED (no clawback) |
| **Decayed-bid partial fill** (99% fill at 0.90 at 299 elapsed auction ledgers, i.e. 300 ledgers after creation; `kept = 10 GATED`; debt 425.0427129; cover bid 4.2925022) | reserve spends 4.2925022 | 995.7074978 USDC + 10 GATED | net 4.2925022 USDC for 10 GATED; backstop carries 4,207,500,000 dTokens (about 420.7502 USDC equivalent) | keeps 850 borrowed, 0 GATED | first filler redeems 990 NOTE for 990 GATED; settler pays 0 |
| **Decayed-bid bad-debt top-up** (1% fill at elapsed 200 on a full-reserve loan; `kept = 990 GATED`; debt 850.5785685) | reserve spends 841.5; stranger starts with 10 USDC, tops up 9.0785685, left with 0.9214315 | 8.5 USDC + 990 GATED | net 841.5 USDC for 990 GATED; stranger pays 9.0785685 with no on-chain claim | keeps 850 borrowed, 0 GATED | first filler's 10 NOTE redeem from pooled backing |
| **Zero-bid fill from elapsed ledger 400** (99% fill at elapsed 300, settle at elapsed 400) | reserve spends 0 | 1,000 USDC + 10 GATED | 0 USDC for 10 GATED; backstop carries 4,292,500,000 dTokens (debt accounting units) | keeps 850 borrowed, 0 GATED | first filler redeems 990 NOTE for 990 GATED |
| **Clawback + two full fills from escrow** (`s = 1,000` each loan, 1,000 GATED clawed from loan A) | 0 | 1,000 USDC + 0 GATED | 0 | keeps 850 borrowed, 0 GATED | each filler redeems 1,000 NOTE for 500 GATED |
| **Clawback from cover** (two full fills settled, 1,000 of 2,000 pooled GATED clawed) | 0 | 1,000 USDC + 0 GATED | 0 | keeps 850 borrowed, 0 GATED | each filler redeems 1,000 NOTE for 500 GATED; a later healthy loan joins an empty pool at par |
| **Cancel** before open | 0 | 1,000 USDC | 0 | keeps 1,000 GATED | — |

When a qualifying cover fill runs, the caller's top-up is calculated against the cover's actual auction bid `b` rather than `d - buyer_cap`: `caller_topup = max(0, b - usable)` where `usable = min(cash, buyer_cap)`. A bid at or below `usable` needs no top-up (`web/src/lib/settle.test.ts:77-90`, `contracts/covered-escrow/src/lib.rs:619-666`).

For the partial fill, `s` is set by Blend's auction and the tests assert only `s > 0` (`outsider_fill_cannot_take_note_or_gated`). On repayment instead of settlement, the borrower receives `1,000 - s` GATED and the buyer receives the full 1,000 USDC.

## Experimental quoted reserve

`contracts/reserve-quote` is an **experimental contract** on branch `audit/quotes`, not on this branch. It is proven only by **LOCAL gate tests with mocked authorization trees** (`gates/src/quotes.rs`, 17 tests using `MockAuth`/`MockAuthInvoke`; they model the invocation tree locally and do not exercise actual transaction signatures, and no testnet or mainnet transactions were sent). **It is not part of the 26 Dec testnet deployment.** The frozen contracts (`cover`, `covered-escrow`, `note`, `pool-governor`, `issuer-controller`) are unchanged on that branch.

The quote makes the reserve provider's compensation explicit. The provider commits a reserve to one quote; the quoted borrower can draw it once in one atomic call; the borrower pays a stated premium only when that draw succeeds; and the whole quoted reserve stays in the loan's escrow as its settlement reserve.

### Quote lifecycle

- **Commit.** The constructor binds the market (cover, issuer controller, pool, GATED, NOTE, USDC asset), provider, borrower, `min_collateral`, `max_loan`, `reserve`, `activation_expiry`, `maturity`, `premium` and `min_proceeds`, and pulls the full `reserve` from the provider into the quote. Getters are `quote()`, `status()` and `escrow()`.
- **Draw.** `draw(collateral, borrow, escrow)` is one atomic call requiring the borrower's authorization. It checks `Active` (`WrongState`), `now < activation_expiry` (`Expired`), `collateral >= min_collateral` (`CollateralBelowMin`), `0 < borrow <= max_loan` (`InvalidAmount`, `LoanAboveMax`), and `borrow - premium >= min_proceeds` (`ProceedsBelowMin`). It marks the quote `Drawn`, records the expected escrow address, pre-authorizes only that address for the cover's escrow constructor and the reserve pull, and calls `cover.open_loan(borrower, quote, reserve, maturity)`, which deploys the escrow and pulls the whole reserve from the quote. It rejects a different returned address (`EscrowMismatch`) or changed loan terms (`EscrowTermsMismatch`), calls `issuer-controller.authorize_escrow` and requires the escrow to be authorized on GATED (`NotAuthorized`), calls `escrow.open(collateral, borrow)`, and transfers `premium` from the borrower to the provider **last**. Any earlier failure reverts the whole call, so no premium is paid without a successful draw, and the premium is separate borrower cash: the reserve is never reduced by it.
- **Cancel.** `cancel()` is provider-only while `Active` and returns the quote's full asset balance (the full reserve) to the provider. A `Drawn` or `Cancelled` quote fails `WrongState`.
- **Release.** `release()` is provider-only; an `Active` or `Cancelled` quote fails `WrongState`, and a drawn quote whose escrow is not yet `Settled` fails `NotSettled`. It calls `escrow.claim()` only if the escrow still holds cash or GATED, and treats `EscrowError::NothingToClaim` (4) as no current collection when the escrow holds GATED reserved for the borrower's deferred collateral or as backing for outstanding orphaned NOTE. It then forwards the quote's own cash and GATED balances to the provider; if both are zero it fails `NothingToRelease` (12). The frozen escrow's entitlement rules decide what leaves it; the quote does not take reserved borrower GATED.
- **Storage maintenance.** Every entry point, including `quote()`, `status()` and `escrow()`, extends the quote's instance storage when its remaining TTL is 518,400 ledgers or less, extending it to 1,555,200 ledgers. A quote held longer, or a drawn loan left open longer, needs a successful transaction that reaches it while remaining TTL is 518,400 ledgers or less (and before expiry; a read-only simulation does not persist the extension) to refresh it back to 1,555,200 ledgers. If the entry is archived, the accessing transaction must restore it in its footprint; archival restoration was demonstrated locally through SDK emulation, not a submitted network restoration transaction, and that same call refreshes the TTL to 1,555,200 ledgers.
- **Issuer setup.** GATED's admin must be held by `issuer-controller` with the cover approved, and the issuer owner must authorize each quote contract on GATED once (`set_authorized(quote, true)`) for settled GATED to pass through it, like a redeemer.

### Measured quote terms

Measured directly from `gates/src/quotes.rs` (`SCALAR_7 = 10_000_000`; quoted maturity 30 days, activation expiry 1 day; same-ledger draw and repayment means zero accrued interest, debt = 850 exactly). The 20/17 demo column is linear scaling of the measured terms by 1/50, not a separate test run.

| Measure | Measured gate terms | 20/17 demo scale |
|---|---:|---:|
| Settlement reserve committed | 1,000.0000000 USDC | 20.0000000 USDC |
| Borrower collateral | 1,000.0000000 GATED | 20.0000000 GATED |
| Loan drawn | 850.0000000 USDC | 17.0000000 USDC |
| Premium | 17.0000000 USDC | 0.3400000 USDC |
| Premium as % of loan | 2.00% | 2.00% |
| Premium as % of reserve | 1.70% | 1.70% |
| Minimum proceeds / net to borrower on draw | 833.0000000 USDC | 16.6600000 USDC |
| Reserve in escrow after draw | 1,000.0000000 USDC (intact) | 20.0000000 USDC |
| Provider cash after repayment + release | 1,017.0000000 USDC | 20.3400000 USDC |
| Provider net return on repayment | +17.0000000 USDC | +0.3400000 USDC |
| Provider gross return on committed reserve for the tested repayment outcome | +1.70% | +1.70% |
| Illustrative opportunity cost at 5% annual for 30 days | 4.1095890 USDC | 0.0821918 USDC |
| Premium coverage of that illustrative 30-day opportunity cost | 4.14x | 4.14x |
| Gross committed cash per USDC borrowed (reserve 1,000 + Blend loan 850, divided by 850) | 2.176x | 2.176x |

The repayment return is an immediate-repayment measurement: `draw_pays_premium_only_on_success_and_preserves_reserve` advances no time, so the debt stays 850 USDC exactly. The 1.70% is the **gross return on committed reserve for the tested repayment outcome**, **not an annual or 30-day yield**. The 5% annual opportunity cost is illustrative arithmetic, not a measured duration or a promised return.

Settlement path measured in `settle_release_claims_leftover_cash_and_collateral_for_the_provider` (borrower-called `settle`, no auction, no accrued interest):

| Measure | Value |
|---|---:|
| Reserve before settlement | 1,000.0000000 USDC |
| Debt repaid from reserve | 850.0000000 USDC |
| Reserve used | 85% |
| Leftover cash preserved and delivered to provider | 150.0000000 USDC (15%) |
| Collateral delivered to provider | 1,000.0000000 GATED |
| Provider cash after draw premium + settlement release | 167.0000000 USDC (17 premium + 150 leftover) |
| Borrower cash retained | 833.0000000 USDC |
| Borrower collateral retained | 0 GATED |

Draw pays the provider 17 USDC. Repayment returns 1,000 USDC to the quote. Release forwards that 1,000 USDC, bringing the provider's total cash to 1,017 USDC. On the settlement path the reserve is spent only by the escrow's normal settlement, and the unused 150 USDC plus the 1,000 GATED are claimed and delivered to the provider through `release`.

### Quote tests (`gates/src/quotes.rs`, 17, branch `audit/quotes`)

All are LOCAL gate tests with mocked authorization trees; no testnet or mainnet transactions were sent, and the contract is not part of the 26 Dec testnet deployment.

- `draw_pays_premium_only_on_success_and_preserves_reserve` — the 1,000/850/17 repayment path, the intact reserve in escrow after draw, the 1,017 USDC provider cash after release, a rejected replay, and a repeat `release()` failing `NothingToRelease` with balances unchanged.
- `settle_release_claims_leftover_cash_and_collateral_for_the_provider` — the settlement table above, GATED delivered to the provider, and a repeat `release()` failing `NothingToRelease` with balances unchanged.
- `no_draw_pays_no_premium_and_cancel_returns_the_reserve`, `expiry_rejects_draw_and_the_provider_recovers_the_reserve`, `altered_terms_are_rejected_without_moving_funds`, `minimum_proceeds_failure_opens_no_loan_and_pays_no_premium` (a borrow of 849.9999999 USDC, one atomic unit below 850, fails `ProceedsBelowMin` and pays no premium), `two_competing_offers_each_keep_their_terms_and_reserve` (1,000/850/17 and 800/500/10 offers).
- `wrong_escrow_hint_reverts_atomically_and_quote_stays_usable`, `escrow_opening_failure_reverts_atomically_and_retry_succeeds`, `premium_payment_failure_reverts_atomically_and_retry_succeeds`, `draw_requires_an_approved_cover_and_reverts_atomically`, `only_the_borrower_can_draw_and_only_the_provider_can_cancel_or_release`, `draw_requires_the_borrower_signature_not_another_account`, `release_forwards_repayment_reserve_when_borrower_gated_is_deferred`.
- `active_quote_refreshes_ttl_across_threshold_and_still_draws`, `drawn_quote_refreshes_ttl_across_threshold_and_restores_after_archival`, `expired_quote_instance_is_restored_before_release_uses_its_state`.

## Capital efficiency

- **Full reserve per loan.** The buyer reserves at least the principal (`borrow <= reserve`; `ReserveBelowLoan`) and one reserve cannot back a second loan (`second_loan_needs_its_own_reserve`). Two loans need two reserves.
- **The reserve does not earn.** It stays idle in the escrow and is never supplied to Blend, so the buyer receives no Blend interest or other yield. Blend interest on the borrower's debt goes to the pool's USDC suppliers.
- **The reserve comes back when unused.** Repay returns the full reserve; ordinary settlement returns `R - buyer_cost` on `claim`, where `buyer_cost = min(d, buyer_cap)`; a decayed-bid settlement returns the reserve above the buyer's fair share; `cancel` returns all of it before `open`. Recovered USDC can be reused for another loan.
- **Interest above the reserve is not pre-funded.** When `d > buyer_cap`, a settle caller must top up `max(0, d - buyer_cap)` (for an intact reserve and `d > R`, `d - R`; the decayed-bid path uses the cover bid), capped by `max_topup`; the buyer is never asked for more than `min(d, buyer_cap)`. The buyer's downside is capped at the reserve.
- **The cost of the reserve commitment is no leverage and no yield on the reserve.** The buyer's return is the value of the GATED received minus the USDC paid, less the opportunity cost of idle reserve. In the test case (`C = 1,000`, `d = 850`, `R = 1,000`, mock price 0.90), 850 USDC paid for 1,000 GATED marked at 900 USDC is a 50 USDC paper valuation before risk, expenses and the borrower's choice to repay, and before interest above the reserve, clawback, or opportunity cost. This uses test values, not market data. The reserve is committed cash toward conditional settlement; it is not a guarantee of an exit price or a return.
- **No fee parameters.** No contract charges the buyer or any other party, so there is no fee revenue that offsets the idle-reserve cost. Any fee or yield distribution would be a contract change, not present on this branch.

## Assumed vs implemented

| Item | Status | Evidence |
|---|---|---|
| One reserve per loan; `borrow <= reserve`; reserve held in escrow, not supplied to Blend | Implemented | `contracts/covered-escrow/src/lib.rs` `open`; `second_loan_needs_its_own_reserve` |
| Full reserve returned on repay or cancel; unused reserve returned on claim | Implemented | `open_then_borrower_repays_gets_gated_back_buyer_gets_reserve` (`gates/src/covered.rs`), `buyer_can_cancel_funded_escrow`, `buyer_cannot_block_repay_by_refusing_reserve` |
| Settlement pays debt from the reserve, caller top-up for any shortfall, capped by `max_topup` | Implemented | `settle_with_topup_covers_accrued_interest`, `settle_with_topup_too_low_fails_cleanly` (`gates/src/covered.rs`) |
| Decayed-bid bad-debt path caps the buyer at `buyer_cap`, pulls the caller's top-up before the fill, lets the backstop absorb residual debt, and fills alone at a zero bid from block 400 | Implemented | `decayed_bid_partial_fill_settles_through_bad_debt`, `bad_debt_settle_pulls_topup_before_filling_a_bid_above_cash`, `zero_bid_reaches_zero_at_block_400`, `early_then_late_partial_fills_do_not_settle_over_live_debt` (`gates/src/pool_status.rs` for the last two) |
| Repay and settle still exit a live auction while the pool is on ice or frozen (whole-bid fill up to block 200, `AuctionDecaying` 201-499, `del_auction` at 500+, full debt) | Implemented | `gates/src/pool_status.rs` (`on_ice_with_live_auction_still_repays`, `frozen_with_live_auction_still_repays_one_block_in`, `on_ice_with_live_auction_still_settles`, `frozen_with_live_auction_still_settles`, `active_auction_boundaries_repay_and_settle`, `on_ice_auction_boundaries_repay_and_settle`, `frozen_auction_boundaries_repay_and_settle`, `same_ledger_auction_repay_succeeds_active_and_waits_one_ledger_on_ice_or_frozen`, `partial_percent_auction_repay_needs_a_one_stroop_margin`) |
| NOTE `b_rate` stays one and auction lots are bTokens equal to escrow collateral | Implemented and pinned | `note_b_rate_stays_one_with_zero_l_factor`, `listed_note_l_factor_cannot_return_to_zero`, `auction_lot_matches_escrow_b_token_collateral` |
| Shared pro-rata redemption, delayed two-step request with `min_payout` | Implemented | `orphaned_note_redeems_from_shared_pool`, `redeem_delay_and_min_payout`, `clawback_loss_is_shared_pro_rata`, `cover_clawback_loss_is_shared_pro_rata` |
| No fee, no buyer yield, no keeper reward | Implemented (absent) | No fee or reward field in `contracts/` |
| Buyer can exit an `Open` loan unilaterally | Not supported | `cancel` works only while `Funded`; after `open` the buyer depends on repay, a settle caller, or claim |
| GATED market price and realised value; buyer's opportunity cost | Assumed / off-chain test values | Mock oracle is moved to 0.90 or 0.85 in tests; no contract prices GATED and no market data is claimed |
| Buyer demand for full-reserve cover; issuer approves the cover, each escrow and each redeemer | Assumed / off-chain | Not testable in code; no market data is claimed |
| Legal redemption and enforceability of issuer controls | Assumed / off-chain | Issuer keys, flags and oracle are mocked in tests and testnet |

## What the code does not define

- **Fees.** No contract takes a fee from the buyer, borrower, cover, or redemption. There is no fee field or constant anywhere in `contracts/`.
- **Interest paid to the buyer.** Blend interest accrues on the borrower's USDC debt to the pool's USDC suppliers. On `repay` the borrower pays it; on `settle` the buyer's reserve pays it up to the reserve or the buyer's fair share, and the caller pays any excess. None of it is paid to the buyer as interest.
- **Liquidation price or bonus.** The tests observe Blend's fill results; Perihelion does not compute auction prices, `s`, `b`, or the filler's assumed debt.
- **A reward for `settle`, `sync_orphans` or `complete_redeem` callers.** No fee, reimbursement, or incentive is paid to a stranger who calls these; `complete_redeem` always pays the holder, never the caller. The keeper in `keeper/` in this checkout (merged in `fa2cf91`) is meant to make these calls on a schedule; its local-network integration run is recorded in `keeper/README.md`, it is not deployed on testnet, and its [long-redemption run](../keeper/test/local/long-redeem.result.md) passed on a local Stellar network. Transaction `4deacd86a43ab4f26d2eee283e101148a7b5c4907dfaf883eba556afd11e369a` paid the holder 17.5 GATED at the pro-rata pool rate.
- **Recourse after a clawback or revocation.** There is no insurance fund, reserve, or alternate payout path. A revoked buyer cannot redirect GATED; a clawed-back asset is simply gone from the escrow or the cover.
- **Off-chain valuation or legal claim.** The contracts price nothing and define no legal rights; the oracle is Blend's mock in the tests and testnet runs.
