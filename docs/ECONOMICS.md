# Buyer economics

**Who pays whom.** The buyer is the party that locks cash for one loan. The borrower pays Blend's interest to the pool's USDC lenders. If the loan uses our separate, experimental fee contract, the borrower also pays the buyer a fixed fee when the loan opens. If the loan is not repaid, the buyer's locked cash pays the debt and the buyer can collect the shares.

**One worked example.** The buyer locks 860 USDC behind an 850 USDC loan on 1,000 shares. The borrower pays the buyer 6.00% a year on the 860: 4.24 USDC for 30 days. We set this rate; it is not a market price.

- *Repaid:* the buyer gets its 860 back and keeps the 4.24.
- *Not repaid:* the buyer spends about 850 and gets the 1,000 shares, unless outside bidders took some.
- *Not repaid, and the issuer took the shares back:* the buyer is down 845.76, before Blend's interest.

**When a buyer should not do it.** For the fee alone. Lending the same cash at 5%, our example rate, earns only 0.71 USDC less, and one take-back costs as much as about 200 such fees ([the comparison](pilot.md#2-reserve-provider-decision-sheet)). A dealer that does not want the shares should simply lend.

Sections:

- [What the buyer earns and risks](#what-the-buyer-earns-and-risks)
- [Every ending in one table](#worked-example-with-the-test-numbers)
- [Who the buyer is](#who-the-buyer-is) and [what the reserve covers](#what-the-reserve-covers), with the formulas
- [Each exit in detail](#exits-who-pays-and-who-gets-what)
- [The fee contract](#experimental-quoted-reserve)
- [What is assumed](#assumed-vs-implemented) and [what the code does not define](#what-the-code-does-not-define)
- [Measured local experiments](#measured-local-experiments), and [the dealer cash exit](#9-dealer-cash-exit-experimental)

## What the buyer earns and risks

GATED means the issuer's shares and NOTE our receipt for them. The escrow is the contract that holds one loan's shares and the buyer's cash; the cover is the contract that issues NOTE for all loans. Every formula is taken from the contracts in this checkout. Test names refer to `gates/src/attacks.rs`, `gates/src/covered.rs` or `gates/src/pool_status.rs` unless another file is named. The numbers after the example above are test values, not market data.

### Earnings

- **Repaid.** The buyer gets exactly its reserve back and no GATED, so the core contracts leave it with zero (`open_then_borrower_repays_gets_gated_back_buyer_gets_reserve`). In a local test and in two testnet loans the locked cash was a token that [gained value while it waited](yield-cash.md).
- **Settled.** The buyer gives up the part of the reserve that repays Blend. It receives the rest, plus the GATED that no bidder took. If the loan has no Blend debt left at settlement, that GATED goes to the borrower instead.
- **The gain is the discount.** In the tests the buyer spends 850 USDC and receives 1,000 GATED. At the mock price of 0.90 that is worth 900 USDC, a margin of 50 USDC. This is a paper valuation before risk, expenses and the cost of idle cash; it is not a guaranteed return, and it depends on the price of GATED at claim time.
- **Fees.** The core contracts have no fee, spread, origination fee or performance fee. The only charge is the borrower's premium in the experimental [`reserve-quote`](#experimental-quoted-reserve).

### Capital efficiency

**In the core contracts, the reserve earns nothing while it waits.** It is never supplied to Blend. It must be at least the principal, and one reserve cannot back a second loan (`second_loan_needs_its_own_reserve`). What is not used comes back and can back another loan. The optional [working cash](working-cash.md) and [yield cash](yield-cash.md) test markets let locked cash earn instead.

### Risks

- **The issuer takes the shares back.** Before the buyer's `claim`, that leaves it without shares from that escrow; it still receives the remaining cash (`clawback_on_one_loan_is_isolated`). **The fee is paid for taking the risk and does not cover the loss.** The buyer loses the cash used to repay the lender, not all it locked; it gets the rest back. In our example the reserve spends 850 USDC to repay Blend, and the buyer keeps the 10 USDC leftover and the fee: `860 - 10 - 4.24 = 845.76 USDC` lost before Blend's interest (850 USDC without the fee).
- **The shares fall further.** If GATED is worth less than the buyer paid, the buyer loses the difference. Its loss is capped at the reserve.
- **A bidder takes the shares first.** An outsider who fills a liquidation auction takes NOTE and matching debt. The buyer then gets fewer shares or none, and pays at most its fair share of the reserve.
- **No way out after `open`.** `cancel` works only before (`buyer_can_cancel_funded_escrow`). After that the buyer can `settle` only like any stranger: once the loan is due, in a live auction or free of debt, and paying any top-up itself. If the debt exceeds the reserve and nobody adds the rest, the loan stays `Open` and the reserve stays locked.
- **Blocked delivery.** If the issuer has revoked the buyer, the shares wait in the escrow, and the leftover USDC is still paid (`revoked_buyer_cannot_block_settlement`). If the buyer cannot receive USDC, the cash waits (`buyer_cannot_block_repay_by_refusing_reserve`). `claim` can be repeated, but GATED cannot be sent to another address.
- **Limits of the market itself.** A coarse price feed or a queued backstop can delay an exit. A late free fill, a planned default, a take-back from a frozen escrow and impaired NOTE can cost lenders, the backstop or NOTE holders. All are in [SECURITY.md](../SECURITY.md#operational-and-issuer-limits).

**A price fall of about 0.6% lets the buyer take all the shares for the debt.** This is a gain for the buyer and a risk for the borrower:

- Inputs: 1,000 shares at 1.00, an 850 USDC loan (85% loan to value), and the test pool's factors of 0.90 and 0.95.
- An auction can start at a collateral value of `850 / (0.90 x 0.95) = 994.15` USDC, or 0.99415 per share. That is a fall of `(1,000 - 994.15) / 1,000 = 0.585%`.
- The buyer can then settle and receive all 1,000 shares for the 850 USDC debt. Its gain is the difference between their value and 850 USDC, not the fee.

## Worked example with the test numbers

These letters are used from here on:

| Letter | Meaning | In the tests |
|---|---|---|
| `C` | GATED the borrower posted | 1,000 |
| `R` | The buyer's reserve in USDC | 1,000 |
| `d` | The loan's Blend debt, `ceil(d_tokens * d_rate / 1_000_000_000_000)` | 850 before interest |
| `s` | NOTE that bidders won, called orphaned NOTE; `min(C, s)` GATED backs it | set by Blend's auction |
| `kept` | NOTE collateral the escrow has left, rounded up | `C - s` |
| `buyer_cap` | The buyer's fair share, `min(R, R * kept / C)` | `R` if nobody bid |
| `b` | The bid the cover pays in a late auction | falls to 0 at ledger 400 |

At **open** the escrow takes `1,000 USDC` from the buyer and `1,000 GATED` from the borrower. The cover mints `1,000 NOTE`, the escrow supplies it to Blend, and Blend sends `850 USDC` to the borrower. The price is then moved to `0.90` (`set_note_price(0_9000000)`). The borrower keeps the 850 USDC in every ending below unless it repays (a cancelled loan never paid it out).

| Ending | Reserve spent | Buyer receives | Everyone else |
|---|---|---|---|
| **Repay**, no bidder | 0 | 1,000 USDC | Borrower pays `d` and gets 1,000 GATED back |
| **Settle** by the borrower, or by anyone after maturity, `d = 850` | 850 | 150 USDC + 1,000 GATED (worth 900 at 0.90) | The caller pays and receives nothing |
| **Settle** with `d = 1,040 > R` | 1,000 | 1,000 GATED (worth 900 at 0.90) | The caller adds 40 and is not repaid |
| **Take-back of all 1,000 shares**, no bidder, then settle, `d = 850` | 850 | 150 USDC, no shares | Other loans are not touched |
| **Full liquidation** (`s = 1,000`, `d = 0`), then settle | 0 | 1,000 USDC | The bidder repays the debt it took and redeems 1,000 GATED; after a late fill the backstop carries the rest of the debt |
| **Partial liquidation**, ordinary path | `min(d, buyer_cap)` | The rest of the USDC + `1,000 - s` GATED | The caller adds `d - buyer_cap` if `d` is higher; the bidder redeems `s` GATED |
| **The same, with the cap** (`d = 600`, `s = 500`, `kept = 500`) | 500 | 500 USDC + 500 GATED | The caller adds 100 and has no claim on it; the bidder redeems 500 GATED |
| **Late 99% fill** (at 299 elapsed ledgers, `kept = 10`, `d = 425.0427129`, `b = 4.2925022`) | 4.2925022 | 995.7074978 USDC + 10 GATED | The backstop carries 4,207,500,000 `dTokens`, about 420.7502 USDC; the bidder redeems 990 GATED |
| **Late 1% fill** (at 200, `R = 850`, `kept = 990`, `d = 850.5785685`) | 841.5 | 8.5 USDC + 990 GATED | A stranger brings 10 USDC, adds 9.0785685 and keeps 0.9214315 |
| **Zero bid** (99% fill at 300, settled at 400) | 0 | 1,000 USDC + 10 GATED | The backstop carries 4,292,500,000 `dTokens`; the bidder redeems 990 GATED |
| **Take-back of 1,000** after two full fills, from one escrow or from the cover | 0 | 1,000 USDC | Each bidder redeems 1,000 NOTE for 500 GATED |
| **Cancel** before open | 0 | 1,000 USDC | The borrower keeps its 1,000 GATED |

`dTokens` are Blend's debt units; the USDC value uses the rate the test recorded. That debt becomes a loss for backstop depositors when Blend's bad-debt auction runs. If the borrower repays after a partial liquidation, it gets `1,000 - s` GATED and the buyer its full 1,000 USDC.

## Who the buyer is

The buyer is the party that reserves USDC for one loan. It is not a Blend depositor.

- `cover.open_loan(borrower, buyer, reserve, maturity)` needs both signatures. It rejects `buyer == borrower` (`CoverError::InvalidParties`) and `reserve <= 0` (`CoverError::InvalidReserve`, `contracts/cover/src/lib.rs:324-329`). It also checks that the cover is approved on GATED, that the governor is the pool's admin and guards this NOTE and cash, that NOTE cannot be borrowed, and that the price feed has at least 14 decimals (`334-353`; [why](reference.md#why-the-price-feed-needs-14-decimals)).
- The escrow's constructor pulls the reserve from the buyer (`contracts/covered-escrow/src/lib.rs:414-446`).
- Only the buyer can call `cancel` (`contracts/covered-escrow/src/lib.rs:511-526`) and `claim` (`844-874`).

## What the reserve covers

**At `open`** the borrower and the buyer both sign the exact collateral and draw, so a borrower alone cannot draw 1 stroop and lock the reserve. `borrow_amount <= reserve`, or the call fails `EscrowError::ReserveBelowLoan` (`contracts/covered-escrow/src/lib.rs:454-471`). At or after maturity it fails `EscrowError::LoanMatured` (21), and the buyer can still `cancel`.

**At `repay`** the reserve is not touched.

**At an ordinary `settle`** the buyer's cash pays the debt, and the caller adds what is missing (`contracts/covered-escrow/src/lib.rs:678-834`):

1. `usable` is the escrow's cash, measured before anything is pulled. If bidders took part of the collateral and `d > buyer_cap`, it is capped at `buyer_cap`.
2. The expected shortfall `max(0, d - usable)` is checked against `max_topup`, the constant the caller signed. If it is higher, the call fails `EscrowError::TopupTooLow` and nothing moves.
3. `settle` pulls `max_topup` once, so the caller must hold all of it. It runs the exit, checks the amount really used, and refunds the rest.
4. `Settled` is stored only when the escrow's Blend position is empty (`PositionNotEmpty` 20).

So the buyer pays `min(d, usable)` and the caller `max(0, d - usable)`. The caller is never refunded the buyer's cash, and a top-up never reaches the buyer.

**Example of the cap:** with `R = 1,000`, `d = 600` and half the collateral left, `buyer_cap = min(1,000, 1,000 * 500 / 1,000) = 500`. The buyer pays 500 USDC and the caller must add the other 100. `funded_mixed_fill_settles_and_reconciles_cash` [measures this rule](#measured-local-experiments).

**After a late partial liquidation (`bad_debt_fill`)** the cover takes the rest of the auction and the backstop carries what is left. This path runs only when all of these hold:

- the auction is at least `FULL_BID_BLOCKS` (200) old (`ledger.sequence() >= auction.block + FULL_BID_BLOCKS`);
- NOTE collateral remains and `kept < C`;
- the auction lot covers all of it (`lot_is_all`);
- `d > buyer_cap`.

Otherwise the ordinary path asks for a top-up, so a loan is never marked settled over live debt or locked NOTE (`early_then_late_partial_fills_do_not_settle_over_live_debt`, `young_second_auction_never_settles_over_locked_note`).

1. The escrow estimates the bid (`auction_bid`, `contracts/covered-escrow/src/lib.rs:267-286`), sets `usable = min(cash, buyer_cap)`, and checks and pulls the top-up as above, with the bid in place of the debt.
2. It sends its cash to the cover as `offer` and calls `cover.fill_auction(escrow, offer)`. The cover fills from its own Blend position and repays the bid in one `submit`, then withdraws the NOTE lot to the escrow in a second one, in the same transaction (`contracts/cover/src/lib.rs:510-559`).
3. Blend moves the escrow's remaining debt to the backstop.
4. The escrow burns the NOTE, pools orphans, refunds the unused top-up and stores `Settled`.

The buyer pays `min(b, usable)` and the caller `max(0, b - usable)` (also checked in `web/src/lib/settle.test.ts:82-96`). From auction ledger 400 the bid is zero: no repayment is sent, the buyer pays nothing for `kept`, and the backstop takes the whole remaining debt.

**At `claim`** the buyer receives the unused cash and the GATED that backs no orphaned NOTE. After a debt-free settlement that GATED is reserved for the borrower instead (`BorrowerGated`, `withdraw_gated`; [rule 9](../SECURITY.md#invariants-and-the-tests-that-pin-them)).

**Tests of the top-up.**

- `settle_with_topup_covers_accrued_interest` and `settle_with_topup_too_low_fails_cleanly` post 2,000 GATED and borrow the full 1,000 USDC. After 10,000 blocks the debt exceeds the reserve, so settling needs the shortfall. One stroop less fails `TopupTooLow` and leaves the loan `Open`.
- `settle_topup_auth_survives_interest_normal_path`, `settle_topup_auth_survives_decaying_bad_debt_bid` and `settle_topup_auth_survives_on_ice_and_frozen_live_auction` show that the signed constant still works after more interest accrues, and check the exact refund.

## Exits: who pays and who gets what

### 1. Repay (borrower, any time while `Open`)

`escrow.repay(max_amount)` needs the borrower's signature and `max_amount >= d` (`MaxBelowDebt`, `repay_below_debt_fails_cleanly`).

| Party | Pays | Receives |
|---|---|---|
| Borrower | `max_amount` USDC; the excess above `d` is refunded | `C - min(C, s)` GATED: all of `C` if nobody bid |
| Buyer | nothing | the full reserve `R` |
| Pool | none | `d` USDC; the NOTE collateral is returned and burned |
| Orphaned-NOTE holder | none | keeps its claim on `min(C, s)` GATED in the shared pool |

In code (`contracts/covered-escrow/src/lib.rs:549-637`): the escrow takes `max_amount`, clears a live auction, and sends Blend only the requests it needs: `Repay`, `DeleteLiquidationAuction`, `WithdrawCollateral`. It burns the NOTE it withdrew, pools orphans, and then pays the borrower's refund, the buyer's reserve and the borrower's GATED. A payment that fails stays reserved (`cash_held`, `borrower_gated_held`) and can be collected later.

If a liquidation already cleared the debt, `repay` works the same way and refunds the whole `max_amount` (`full_liquidation_fill_still_settles`). Other tests: `repay_clears_live_auction_and_returns_gated`, `repay_max_amount_absorbs_accrued_interest`, and those of [rule 18](../SECURITY.md#invariants-and-the-tests-that-pin-them) for a paused pool.

### 2. Settle by the borrower (any time while `Open`)

`escrow.settle(borrower, max_topup)` works before maturity and without an auction.

| Party | Pays | Receives |
|---|---|---|
| Borrower | net `max(0, d - usable)` as a top-up; none when the reserve covers the debt | keeps the USDC it borrowed; no GATED and no part of the reserve |
| Buyer | nothing at settlement | on `claim`: `R - min(d, buyer_cap)` USDC and `C - min(C, s)` GATED |
| Pool | none | `d` USDC; the NOTE collateral is returned and burned |
| Orphaned-NOTE holder | none | a claim on `min(C, s)` GATED in the shared pool |

If the loan has no Blend debt left, that GATED goes to the borrower and not to the buyer, here and in section 3 ([rule 9](../SECURITY.md#invariants-and-the-tests-that-pin-them)).

Test: `settle_with_topup_covers_accrued_interest` (the borrower's balance falls by the shortfall, the escrow cash ends at zero, and the GATED stays in the escrow).

### 3. Settle by a stranger after maturity, while an auction is live, or when the loan is debt-free

The money moves as in section 2, with the stranger paying any top-up. It receives nothing from any contract path: no fee, no refund of the top-up, no claim on the GATED. Any other time its call fails `NotSettleable` ([rule 9](../SECURITY.md#invariants-and-the-tests-that-pin-them)). In a pool that is on ice or frozen a live auction can make it [wait](../SECURITY.md#blend-pool-status-and-backstop-dependence).

Tests after maturity: `full_liquidation_fill_still_settles`, `zero_debt_with_collateral_still_settles`. During a live auction: `open_then_settle_with_live_auction_buyer_claims_gated`, `decayed_bid_partial_fill_settles_through_bad_debt`, `on_ice_with_live_auction_still_settles`, `frozen_with_live_auction_still_settles`.

### 4. Liquidation (partial, full and decayed-bid partial)

When Blend marks the position unhealthy, a liquidation auction can start. While it is live, anyone may `settle`, or a bidder can fill it with Blend's `FillUserLiquidation`.

- **The debt moves, it does not disappear.** The bidder takes NOTE and a matching part of the debt. In the tests it repays that debt in full before it withdraws the NOTE (the helper `liquidator_withdraws_note`). Blend sets the split; the tests assert `outsider_debt > 0`, not the exact amount.
- **The bidder holds no shares yet.** It must be approved by the issuer and registered with `register_redeemer`. Then it withdraws the NOTE and redeems it ([section 5](#5-shared-redemption-pool-and-two-step-redemption)).
- **The backing moves by a sync.** The escrow counts orphans as its outstanding NOTE minus its own NOTE collateral, rounded up. It then sends `min(GATED held, orphans)` to the cover, never touching GATED reserved for the borrower ([rules 8 and 10](../SECURITY.md#invariants-and-the-tests-that-pin-them)).
- **Auction age.** Blend sets an auction's block one ledger ahead. Tests that call `jump_blocks(300)` therefore act at 299 elapsed ledgers; those in `gates/src/pool_status.rs` use the stated age exactly.

**Partial fill** (50% at 0.90, 299 elapsed ledgers, `outsider_fill_cannot_take_note_or_gated`). The test asserts `s > 0`, `pooled_notes == s`, `pooled_gated == s`, and `C - s` GATED for the buyer. The bidder redeems `s` GATED. The settlement takes the late path; the same fill in `settle_succeeds_with_cover_deauthorized` costs the buyer 214.6251075 USDC.

**Full fill** (100% at 0.90, 299 elapsed ledgers, `full_liquidation_fill_still_settles`). The escrow ends with no debt and no collateral, and Blend moves the unpaid debt to the backstop (asserted `backstop_debt > 0`). The buyer claims its full 1,000 USDC and no GATED.

**Full fill with collateral left** (100% at 0.85 after 150 blocks, `zero_debt_with_collateral_still_settles`). The debt is gone but some collateral stays. That GATED belongs to the borrower: reserved for it after `settle`, returned to it at `repay`.

**Late 99% fill** (`decayed_bid_partial_fill_settles_through_bad_debt`). Loan 850 USDC, `R = 1,000`, price 0.90, 299 elapsed ledgers:

1. The first bidder leaves `kept = 10 GATED` and a debt of `425.0427129 USDC`. So `buyer_cap = R * kept / C = 10 USDC`.
2. A stranger calls `settle(stranger, 0)`. The expected bid is below `usable = 10 USDC`, so no top-up is needed.
3. The escrow offers the cover its `1,000 USDC`. The cover fills the last 10 NOTE for `b = 4.2925022 USDC`, and `995.7074978 USDC` comes back.
4. The 990 GATED behind the bidder's 990 NOTE move to the cover. Blend moves the remaining debt to the backstop, whose liability rises from 0 to `4_207_500_000` `dTokens`: `425.0427129` less `4.2925022`, about `420.7502 USDC` with rounding.
5. The buyer claims `995.7074978 USDC` and 10 GATED. The bidder repays its Blend debt and redeems its 990 NOTE one to one (`liquidator_repays_withdraws_and_redeems`).

**Late 1% fill with a top-up** (`bad_debt_settle_pulls_topup_before_filling_a_bid_above_cash`). Reserve and loan are both `850 USDC`, and after 300,000 blocks the debt exceeds the reserve:

- At auction age 200 a bidder takes 1%. That leaves `kept = 990 GATED`, a debt of `850.5785685 USDC` and `buyer_cap = 850 * 990 / 1,000 = 841.5 USDC`.
- The shortfall is `9.0785685 USDC`. A `max_topup` one stroop lower fails `TopupTooLow` and leaves the loan `Open` and the auction live.
- With `10 USDC` signed, the stranger gets `0.9214315 USDC` back. The buyer claims `8.5 USDC` and 990 GATED. The escrow's Blend position and auction are empty.

A second auction younger than 200 ledgers takes the ordinary path. `young_second_auction_never_settles_over_locked_note` settles at ages 0, 1, 50, 199, 200 and 201 with an empty Blend position, and `deterministic_young_second_auction_never_settles_over_locked_note` (`gates/src/invariants.rs`) pins the sequence.

**Zero bid from ledger 400** (`zero_bid_reaches_zero_at_block_400`, `zero_bid_partial_fill_settles`). After a 99% fill at age 300, the bid for the last 1% is `425,001` stroops at age 399 and zero at 400 and 401. The buyer then pays nothing for 10 GATED and claims its full reserve. The backstop takes `4_292_500_000` `dTokens`, against `4_292_075_000` at 399; the test records no conversion rate. Anyone can delete a stale, partly filled auction at age 500; a new one then decays to zero and settles the same way (`stale_partial_auction_deleted_then_new_auction_settles`).

**Early and late fills mixed** (`early_then_late_partial_fills_do_not_settle_over_live_debt`). A bidder takes 50% at age 99 and 99% of the rest at age 359. The auction then holds only part of the escrow's NOTE, so `settle` asks for a top-up and fails `TopupTooLow` without one. Once the auction is stale it is deleted, a new one for all the kept NOTE decays to zero, and a stranger settles. The backstop takes the remaining debt.

### 5. Shared redemption pool and two-step redemption

**`request_redeem(holder, amount, min_payout)`** (`contracts/cover/src/lib.rs:587-629`) needs the holder's signature. It burns the NOTE at once, reserves `amount` of the pool, stores `ready_ledger = sequence + 17280` and emits `redeem_requested` (`amount`, `min_payout`, `ready_ledger`). It fails:

- `InvalidAmount` if `amount <= 0 || min_payout < 0`;
- `RedeemPending` if a request is already open;
- `ExceedsOutstanding` if `amount > pooled_notes - pending`.

**`complete_redeem(holder)`** (`660-699`) can be called by anyone from `ready_ledger` on. It pays `floor(amount * pooled_gated / pooled_notes)`, where `pooled_gated` is the lower of the stored figure and the cover's live GATED balance (`257-265`), and emits `redeem_completed`. It fails, and an open request stays pending, with:

- `NoRedeemRequest` or `RedeemTooEarly`;
- `ExceedsOutstanding` if the request exceeds `pooled_notes`;
- `PayoutBelowMin` or `ZeroPayout`.

**`cancel_redeem(holder)`** (`632-653`) is for the holder only. It mints the NOTE back, frees the reservation and emits `redeem_cancelled`. The pool totals do not change, and a new request starts a new delay.

**A payout estimate is not a guarantee.** The rate uses the pool at completion and counts only orphans already synced. The delay gives impaired loans time to sync, but anyone can complete a ready redemption before other losses enter the pool.

Tests: `redeem_delay_and_min_payout` (too early at `REDEEM_DELAY - 1`, completes at `REDEEM_DELAY`), `orphaned_note_redeems_from_shared_pool` (if the holder's approval is revoked, completion reverts, the request stays pending, and it succeeds after a new approval), and the others of [rule 11](../SECURITY.md#invariants-and-the-tests-that-pin-them).

### 6. Clawback

Clawback is an issuer action on the GATED Stellar Asset Contract, not a Perihelion entry point. If the loan it hits is not repaid, its buyer loses the shares and keeps the cash left after the debt. Orphaned-NOTE holders share any shortfall of the one pool pro rata, whether the clawback hits an escrow or the cover. Other loans' borrowers and buyers are not affected. There is no insurance fund or other payout.

- **Before any liquidation** (`clawback_on_one_loan_is_isolated`). The issuer takes back loan A's 1,000 GATED. The cover refuses more NOTE for it (`InsufficientBacking`). On settlement the reserve pays the debt, and the buyer receives `R - debt_a` USDC and no GATED. Loans B and C, opened later, settle and repay normally.
- **From an escrow after full fills** (`clawback_loss_is_shared_pro_rata`). Two loans of 1,000 GATED are fully filled, and 1,000 GATED are taken from loan A. After both settle, `pooled_notes = 2,000` and `pooled_gated = 1,000`. Each bidder gets `floor(1,000 * 1,000 / 2,000) = 500` GATED for its 1,000 NOTE.
- **From the cover after settlement** (`cover_clawback_loss_is_shared_pro_rata`). The pool holds 2,000 of each, and 1,000 GATED are taken. Each bidder's 1,000 NOTE again redeems for 500. A later healthy loan joins the empty pool at par.
- **During the redemption delay** (`open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata`). Loan B has pooled 1,000 NOTE and GATED, and its holder requests redemption. Loan A, still `Open`, has lost its 1,000 GATED and is synced before the delay ends. The pool is then 2,000 NOTE to 1,000 GATED, so each holder gets 500, not 1,000.
- **Rounding** (`rounding_never_overpays`). One stroop is taken back from a full fill. After 100 redemptions of 1,000,000 stroops the pool still equals the exact remainder. The last redemption empties it, and the total paid never exceeds what it held.

### 7. Cancel

`escrow.cancel()` works only before `open` and only for the buyer, who gets the full reserve back (`buyer_can_cancel_funded_escrow`). There is no fee or interest, and the borrower's GATED never moved. The status becomes `Settled`: a later `open` fails `WrongState` and `claim` fails `NothingToClaim`. On an `Open` loan `cancel` fails `WrongState`.

### 8. Settlement without GATED authorization

`settle` and `repay` close the loan while the escrow or cover is deauthorized. The shares wait until the issuer authorizes again ([rule 8](../SECURITY.md#invariants-and-the-tests-that-pin-them)).

| Test | At once | After authorization and a sync |
|---|---|---|
| `settle_succeeds_with_cover_deauthorized` | Buyer claims its cash and `C - s` GATED | The cover receives the `s` GATED |
| `settle_succeeds_with_escrow_deauthorized` | Buyer claims its cash (`785.3748925` USDC); all `C` GATED stay in the escrow | The cover receives `s`, the buyer can claim `C - s` |
| `repay_succeeds_with_cover_deauthorized` | Borrower gets `C - s` GATED, buyer its full reserve | The cover receives `s` |
| `repay_succeeds_with_escrow_deauthorized` | Buyer gets its full reserve; the borrower's GATED is held apart from claims and syncs | Borrower collects with `withdraw_gated()` |

After a partial clawback the borrower is paid before orphan backing, up to what survives, and the rest stays owed (`partial_clawback_withdraw_before_orphan_sync`, `partial_clawback_sync_before_withdraw`).

## Experimental quoted reserve

`contracts/reserve-quote` is an **experimental contract**. It ran on public testnet with signed transactions from our own accounts ([results](market.md)). Its 17 gate tests (`gates/src/quotes.rs`) are local and mock the authorization trees (`MockAuth`/`MockAuthInvoke`), so they check no real signatures. It has no mainnet deployment.

`scripts/demo-quote.sh` (`make demo-quote`) runs the contract with signed transactions: four paid loans, one repaid, one closed during a liquidation auction, one frozen and one taken back. A full run finished on a local Stellar network on 24 December 2026. `scripts/verify_quote_loans.py` accepted its 78 transactions; the record is not in the repository.

**Our example.** The fee of 6.00% a year is on the 860 USDC reserve, counted by the day: `860 * 0.06 * 30 / 365 = 4.24` USDC for 30 days, 0.14 for one day. Over a year that is 51.60 USDC, about 6.1% of the loan, before Blend's interest. The contract stores the fee as a fixed `premium` (`contracts/reserve-quote/src/lib.rs:440-444`). It is paid only if the draw succeeds, is not refunded on early repayment, and never comes out of the reserve.

### Quote lifecycle

- **Commit.** The constructor fixes the market (cover, issuer controller, pool, GATED, NOTE, USDC asset), provider, borrower, `min_collateral`, `max_loan`, `reserve`, `activation_expiry`, `maturity`, `premium` and `min_proceeds`, and pulls the full `reserve` from the provider. Getters are `quote()`, `status()` and `escrow()`.
- **Issuer setup.** `issuer-controller` must hold GATED's admin, with the cover approved. The issuer's owner must authorize each quote contract on GATED once (`set_authorized(quote, true)`), so that settled GATED can pass through it.
- **Cancel.** `cancel()` is provider-only while `Active` and returns the quote's full asset balance. A `Drawn` or `Cancelled` quote fails `WrongState`.

**Draw.** `draw(collateral, borrow, escrow)` is one atomic call signed by the borrower. Any failure reverts all of it, so no premium is paid without a loan.

1. It checks `Active` (`WrongState`), `now < activation_expiry` (`Expired`), `collateral >= min_collateral` (`CollateralBelowMin`), `0 < borrow <= max_loan` (`InvalidAmount`, `LoanAboveMax`) and `borrow - premium >= min_proceeds` (`ProceedsBelowMin`).
2. It calls `cover.open_loan(borrower, quote, reserve, maturity)`. The quote is the buyer, so no other buyer's loan can move the escrow address it expects. Another address fails `EscrowMismatch`, changed terms `EscrowTermsMismatch`.
3. It calls `issuer-controller.authorize_escrow` and requires the escrow to be authorized on GATED (`NotAuthorized`).
4. It calls `escrow.open(collateral, borrow)`, and transfers `premium` from the borrower to the provider last.

**Release.** `release()` is provider-only. An `Active` or `Cancelled` quote fails `WrongState`, and a loan that is not yet `Settled` fails `NotSettled`. It collects what `escrow.claim()` allows and forwards the quote's cash and GATED to the provider; if both are zero it fails `NothingToRelease` (12). It never takes GATED reserved for the borrower or for orphaned NOTE (`EscrowError::NothingToClaim`, 4, then counts as nothing to collect). **The provider must be approved for the shares whenever the quote has shares to send, even a tiny amount.** Otherwise the whole call fails and its cash waits until the issuer acts ([SECURITY.md](../SECURITY.md#operational-and-issuer-limits)).

**Storage.** Every entry point, getters included, extends the quote's instance storage to 1,555,200 ledgers when 518,400 or fewer remain. A read-only simulation does not. A quote held longer needs a real transaction in that window; if the entry is archived, that transaction must restore it in its footprint. Restoring was shown locally through SDK emulation, not on a network.

### Measured quote terms

**This is an earlier local experiment with its own terms, not our price.** From `gates/src/quotes.rs`: maturity 30 days, activation expiry 1 day, and draw and exit in the same ledger, so no interest accrues.

| Measure | Repaid | Settled by the borrower, no auction |
|---|---:|---:|
| Reserve committed / collateral / loan | 1,000 USDC / 1,000 GATED / 850 USDC | the same |
| Premium | 17 USDC (2.00% of the loan, 1.70% of the reserve) | the same |
| Minimum proceeds, paid to the borrower on draw | 833 USDC | the same |
| Reserve in escrow after the draw | 1,000 USDC | the same |
| Reserve used | 0 | 850 USDC (85%) |
| Provider's cash after `release` | 1,017 USDC | 167 USDC (17 premium + 150 leftover) |
| Provider's GATED | 0 | 1,000 |

On repayment the provider's gross return on the reserve is +1.70%. That is **not an annual or 30-day yield**. Cash committed per USDC borrowed is 2.176x (reserve 1,000 + Blend loan 850, divided by 850).

### Quote tests (`gates/src/quotes.rs`, 17)

- The two results above, and a second `release()` failing `NothingToRelease`: `draw_pays_premium_only_on_success_and_preserves_reserve`, `settle_release_claims_leftover_cash_and_collateral_for_the_provider`.
- Terms: `no_draw_pays_no_premium_and_cancel_returns_the_reserve`, `expiry_rejects_draw_and_the_provider_recovers_the_reserve`, `altered_terms_are_rejected_without_moving_funds`, `minimum_proceeds_failure_opens_no_loan_and_pays_no_premium` (a borrow of 849.9999999 USDC fails `ProceedsBelowMin`), `two_competing_offers_each_keep_their_terms_and_reserve` (1,000/850/17 and 800/500/10).
- Failures and signatures: `wrong_escrow_hint_reverts_atomically_and_quote_stays_usable`, `escrow_opening_failure_reverts_atomically_and_retry_succeeds`, `premium_payment_failure_reverts_atomically_and_retry_succeeds`, `draw_requires_an_approved_cover_and_reverts_atomically`, `only_the_borrower_can_draw_and_only_the_provider_can_cancel_or_release`, `draw_requires_the_borrower_signature_not_another_account`, `release_forwards_repayment_reserve_when_borrower_gated_is_deferred`.
- Storage: `active_quote_refreshes_ttl_across_threshold_and_still_draws`, `drawn_quote_refreshes_ttl_across_threshold_and_restores_after_archival`, `expired_quote_instance_is_restored_before_release_uses_its_state`.

## Assumed vs implemented

Everything described above under earnings, reserve and exits is implemented, with the tests named there. These points are assumed or do not exist:

| Item | Status |
|---|---|
| A buyer leaving an `Open` loan alone | Not supported |
| GATED's market price and realised value; the buyer's cost of idle cash | Assumed. The mock oracle is moved to 0.90 or 0.85 in tests; no contract prices GATED. |
| Buyers wanting full-reserve cover; an issuer approving the cover, each escrow and each redeemer | Assumed. Code cannot test it. |
| Legal redemption and enforceability of issuer controls | Assumed. Issuer keys, flags and oracle are mocked in tests and testnet. |

## What the code does not define

- **Liquidation price or bonus.** Blend's auction sets `s`, `b` and the debt a bidder takes; Perihelion computes none of them.
- **A reward for callers** of `settle`, `sync_orphans` or `complete_redeem`. The keeper in `keeper/` (merged in `fa2cf91`) is meant to make these calls on a schedule; its local-network integration run is recorded in `keeper/README.md`, it closed a loan on testnet but does not run there all the time, and its [long-redemption run](../keeper/test/local/long-redeem.result.md) passed on a local Stellar network.
- **Recourse after a clawback or revocation.** A revoked buyer cannot redirect GATED, and shares taken back are simply gone from the escrow or the cover.
- **Off-chain valuation or a legal claim.** The contracts define no legal rights.

## Measured local experiments

These are **LOCAL gate-test results** against Blend v2's pinned wasm and the repository contracts; no testnet or mainnet transactions were sent. Unless a line says otherwise, tests are in `gates/src/audit.rs` and both loans have equal terms: 1,000 GATED, 850 USDC borrowed, 1,000 USDC reserve, mock price 0.90, auction age 300 ledgers, no earlier fill. The direct loan is `loan-escrow`, which puts the shares themselves in Blend.

**A. Matched issuer freeze** (`experiment_a_normal_settlement_matched_direct_and_covered`, `experiment_a_frozen_escrow_settlement_and_recovery`). A third party tries to settle both loans at a debt of 850.0004272 USDC. A direct loan can also clear its debt in a freeze if it repays without withdrawing in the same call, which `loan-escrow` does not do; [what still sets covered loans apart](../SECURITY.md#raw-shares-with-the-same-cash).

| Case | Direct loan | Covered loan |
|---|---|---|
| Held by Blend while open | 1,000 raw GATED | 1,000 NOTE |
| Escrow approved | Settles: debt 0, buyer gets 149.9995728 USDC and 1,000 GATED | The same |
| Escrow frozen | Stays `Open` with its whole debt and 1,000 raw GATED in Blend; buyer gets 0 | Settles: debt 0, buyer gets 149.9995728 USDC; its 1,000 GATED wait in the escrow, none in Blend |
| Approval restored | Settles; buyer gets 149.9995728 USDC and 1,000 GATED | Buyer claims the 1,000 GATED |

**B. Liquidation timing** (`experiment_b_liquidation_timing_controls`). Covered loans only; the caller adds nothing in any case:

| Settled | Debt | Buyer spends | Buyer gets back | Backstop liability |
|---|---|---|---|---|
| At age 0, no fill | 850.0000015 | 850.0000015 | 149.9999985 USDC, 1,000 GATED | 0 |
| At age 300, no fill | 850.0004272 | 850.0004272 | 149.9995728 USDC, 1,000 GATED | 0 |
| At age 300, after a 99% outside fill | 429.2502158 | 4.2500022 | 995.7499978 USDC, 10 GATED | +4,250,000,000 `dTokens` |

In the last case the bidder owed 420.7502115 USDC after settlement, repaid it in full and redeemed 990 GATED.

- *Too little cash* (`experiment_b_insufficient_funding_and_zero_contribution`). With a reserve of only 850 USDC the shortfall is 0.0004272 USDC (4,272 stroops). A `max_topup` of zero or 4,271 stroops fails `TopupTooLow`, leaves the loan `Open` and keeps the 850 USDC in escrow. With the exact shortfall a stranger adds 0.0004272 USDC, and the buyer spends 850 USDC and receives 1,000 GATED.
- *Paused pool* (`experiment_b_inactive_pool_waiting_periods`). On ice (status 3) or frozen (status 5), settling at age 300 fails `AuctionDecaying` and leaves the loan `Open`. At age 500 it succeeds: the buyer spends 850.0007111 USDC and receives 1,000 GATED, and the backstop takes nothing.

**C. The issuer never authorizes the pool** (`experiment_c_pool_never_authorized_for_gated`). `gated.admin.authorized(pool)` is false and the pool holds 0 raw GATED at every checked stage: open, 100% fill, settlement, bidder approval and registration, debt repayment, NOTE withdrawal, redemption request and completion. The 1,000 GATED move from borrower to escrow, to the cover at settlement, and to the bidder at completion. The official testnet pool's per-transaction TGATE deltas were not measured.

**D. What a bidder gets** (`experiment_d_matched_auction_positions_and_approval_paths`). A fresh unapproved bidder fills the whole auction of each loan.

- *The same in both:* a position of 1,000 tokens (10,000,000,000 bTokens) with 425.0002136 USDC of debt, and another 100 USDC borrowed against it. After repaying everything, the bidder still cannot withdraw the token without approval. In the end it has 1,000 GATED.
- *Direct loan:* the bidder needs only the issuer's approval, and receives the GATED on withdrawal. Until then Blend holds 1,000 raw GATED.
- *Covered loan:* the bidder needs the issuer's approval and then `register_redeemer`; before approval that fails `CoverError::NotAuthorized`, and approval alone still fails `NoteError::NotAllowed`. It receives the GATED after `request_redeem`, the 17,280-ledger delay and `complete_redeem`. Until then the cover holds the 1,000 GATED and Blend none.

**Direct loan at its due time** (`stranger_settles_intact_direct_escrow_at_exact_maturity_and_buyer_claims_both`, `gates/src/gate_cd.rs`). One second before `maturity` a stranger's settlement fails `NotSettleable`. At `maturity` it settles, the buyer receives the remaining USDC and all 1,000 GATED, and a second claim fails `NothingToClaim`.

**Mixed fills with a paid top-up** (`funded_mixed_fill_settles_and_reconciles_cash`, `gates/src/pool_status.rs`). A top-up of zero or `shortfall - 1` fails `TopupTooLow` and changes nothing. With the exact amount the buyer pays `buyer_cap` and receives the kept GATED, the pool receives the full debt and the backstop's debt stays 0. USDC nets to 0 across buyer, caller, borrower, escrow, Blend pool, cover and liquidator, and GATED stays 1,000 across buyer, cover and escrow.

### 9. Dealer cash exit (experimental)

`contracts/dealer-exit` and `contracts/dealer-holder` let an issuer-approved dealer buy a liquidation bidder's Blend position for USDC, without the bidder ever holding NOTE or GATED. This is a local experiment only: it is not deployed to testnet or mainnet, has no keeper or web integration, and changes no contract of the covered loan. Tests are in `gates/src/dealer.rs`. The holder fixture is `contracts/dealer-exit/testdata/dealer_holder.wasm`; `make verify` rebuilds it and compares it byte for byte.

**Two submits.** The bidder's position holds the seized NOTE, its own USDC collateral and the debt from the fill. Blend's `submit(from, spender, to, requests)` has one destination, and the bidder signs every amount, so the exit uses amounts that do not change between signing and landing:

1. `submit(from = bidder, spender = dealer-exit, to = dealer-exit, [Repay USDC price])`. The contract offers the whole quoted price from the dealer's money; Blend keeps the debt and refunds the rest. The debt grows every ledger, so a signed exact amount would be refused later.
2. `submit(from = bidder, spender = dealer-exit, to = quote holder, [WithdrawCollateral NOTE])`. The NOTE goes straight from the pool to the quote's holder.

The bidder's own USDC collateral stays in Blend, free of debt. It withdraws that with a third submit whenever the pool has the cash.

**One holder per quote.** `create_quote` deploys a small holder contract, bound for good to DealerExit, the dealer, the cover and the quote id. The issuer authorizes it on GATED, and then anyone can call `register_holder(quote_id)`. Without registration the NOTE withdrawal reverts with `NoteError::NotAllowed` and the whole call with it; registering before the approval reverts `CoverError::NotAuthorized` (`unauthorized_dealer_is_rejected_at_quote_execution_and_withdrawal`).

**Quote and execution.** The dealer deposits USDC (`deposit`) and calls `create_quote(dealer, bidder, price, min_proceeds, min_note_out, expires_at)`. The bidder calls `execute(quote_id)` before `expires_at`:

- It requires an open quote, a dealer still approved on GATED, enough of the dealer's money, NOTE collateral, and `price >= debt`.
- The bidder is paid the price less what the repayment cost, at least `min_proceeds`.
- The holder's NOTE balance must rise by at least `min_note_out`; one stroop less reverts everything with `NoteOutputBelowMin`. The withdrawal asks for `floor(position * b_rate / 1e12) + 1`, which is constant because NOTE is never lent out.
- The dealer can cancel an unexpired open quote with `cancel_quote`, for good. Cancelling and expiry move no funds.

The tests sign one ledger before they execute, and the main one runs with less cash in the pool than the bidder's own collateral. Tests: `composition_bidder_position_unwinds_to_registered_dealer_under_real_auth`, `happy_path_quote_repays_debt_delivers_note_and_pays_bidder`, `note_output_below_minimum_is_rejected_and_exact_minimum_executes`, `expired_quote_is_rejected_without_moving_funds`, `cancel_quote_is_dealer_only_terminal_and_reports_expiry`, `proceeds_below_minimum_are_rejected_and_exact_minimum_executes`, `insufficient_dealer_capacity_is_rejected_and_topping_up_executes`, `executed_quote_cannot_be_replayed_and_redemption_cannot_repeat`.

**Redemption.** A quote moves through `Open`, `Executed`, `RedemptionPending`, `Claimable` and `Completed`, or ends `Cancelled` or `Expired`. Several can be pending at once, because each has its own holder and cover request.

- `request_redemption(quote_id, min_payout)` is for the dealer. The holder notes its GATED balance and calls `cover.request_redeem`. `cancel_redemption(quote_id)` undoes it.
- `complete_redemption(quote_id)` is open to anyone. The holder's GATED must rise by exactly the floor payout, which is recorded.
- `claim(quote_id)` is for the dealer and pays out once: the recorded amount, or what is left of it after a clawback. A failed transfer leaves the quote `Claimable`, and an amount below `min_payout` that a clawback left stays claimable.
- `sweep(quote_id)` sends GATED left in a completed quote's holder, such as donations, to the dealer. NOTE cannot be swept.
- A clawback of pooled GATED during the delay lowers the dealer's payout, not the bidder's USDC.

Tests: `impaired_pool_reduces_dealer_redemption_but_not_bidder_proceeds`, `fractional_cover_payout_rounds_down_and_full_withdrawal_leaves_no_residue`, `unrequested_quote_cannot_complete`, `cancelled_redemption_restores_note_and_cannot_pay`, `completed_redemption_cannot_pay_twice`, `failed_claim_transfer_preserves_claimability`, `two_executed_quotes_support_parallel_same_dealer_redemptions`, `claim_after_issuer_clawback_uses_available_balance`, `sweep_moves_leftover_donation_to_dealer_once`, `demo_two_concurrent_quotes_complete_by_different_routes_and_claim_independently`.

**When someone completes the request on the cover directly,** for example the keeper, `complete_redemption` sees `CoverError::NoRedeemRequest` and records what the holder received above its earlier balance.

- Before it trusts that error, it checks that the holder and the cover are still approved on GATED and fails `HolderNotAuthorized` otherwise. The Stellar Asset Contract's `BalanceDeauthorizedError` has the same number, 11, so a freeze could look like a missing request. DealerExit's own codes are 101 to 115 to avoid this.
- Any other cover error passes through and leaves the quote pending.
- A gift of GATED before the request never counts as payout. One sent after it counts only in this recovery.
- Requests are keyed by holder, so equal amounts on another quote cannot complete or cancel this one.

Tests: `direct_cover_completion_is_recoverable_and_does_not_block_later_quotes`, `deauthorized_holder_cannot_trigger_false_recovery`, `cover_errors_other_than_missing_request_propagate_atomically`, `unsolicited_gated_deposits_are_not_credited_as_cover_payout`, `post_request_donation_is_counted_in_recovered_proceeds`, `equal_value_cover_request_cannot_cancel_or_complete_quote`, `rounded_payout_collision_does_not_cross_quote_attribution`, `holder_entry_points_require_dealer_exit_auth`, `unauthorized_cancellation_cannot_cancel_quote_or_cover_request`.

**Known limit.** DealerExit uses 256-bit intermediates and returns `ArithmeticOverflow`; its conversion helpers have unit tests in `contracts/dealer-exit/src/lib.rs`. The frozen cover still computes `request.amount * pooled_gated / pooled_notes` in `i128`, so an out-of-range product there can abort.

**Measured example** (full fill at 0.90 after 300 blocks, `price = 900`, `min_proceeds = 400`):

- The bidder's debt is `429.2502150` USDC, so it is paid `470.7497850`. It recovers `1,000.0000037` USDC of its own collateral and ends with `2,470.7497887` USDC, no NOTE and no GATED, and was never approved.
- The dealer pays 900 USDC, and the holder has 1,000 NOTE. After the delay the dealer claims 1,000 GATED.
- If 200 GATED are clawed back from the cover during the delay, the dealer claims 800, and the bidder's USDC does not change.

A later version of the cover could let anyone read a redeemer's registration, and request the redemption inside the exit transaction. The tested design needs neither.
