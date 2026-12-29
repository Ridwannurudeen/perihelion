# Locked cash that works in the pool

The buyer's locked cash normally waits in the escrow and earns nothing. This page records a test escrow, `contracts/working-escrow`, that puts the buyer's cash into the same Blend pool as an ordinary deposit and uses that deposit to repay the debt when the loan closes. The existing contracts are unchanged; a cover deployed with this escrow's code runs a market of these loans.

**Status: test branch only. Local tests against Blend's pinned contract files, and two loans on public testnet on 29 December 2026 in a practice market of our own. Not part of the released contracts, and it does not merge without the owner's approval.**

## What changes

- **`open`** puts the whole reserve into the pool as a plain deposit, in the same Blend call that posts the NOTE and borrows. A plain deposit is not collateral, so a liquidation auction cannot take it. The escrow keeps no cash of its own (`working_open_deposits_the_reserve_and_refuses_cash_below_the_ceiling`).
- **`open` refuses cash below the debt ceiling.** The ceiling is the debt at which Blend lets anyone start a liquidation: shares x share price / cash price x NOTE factor x cash factor, rounded up. For 1,000 shares at 1.00 in the test pool it is `1,000 x 0.90 x 0.95 = 855`. Until the debt passes it, the deposit covers the debt unless the pool itself loses money. A test checks the escrow's ceiling against Blend's own decision at 48 share prices around the limit (`working_ceiling_matches_blend_liquidation`).
- **Closing nets the deposit against the debt.** One `submit_with_allowance` repays the debt and withdraws the deposit, and Blend pays out only the difference. If Blend cannot pay out the rest, the escrow withdraws only what the repayment brought in, and the rest stays in the pool for the buyer.
- **Anyone may close once the shares are gone.** That is, once the issuer has taken back so many shares that those left would not carry the debt under the same rule. Blend cannot see a take-back, because the NOTE it holds is unchanged. In the test, with 850.2451447 owed, a take-back of 5 of the 1,000 shares leaves the borrower its right to repay, and a sixth lets a stranger close (`working_take_back_lets_a_stranger_close_before_maturity_for_a_fee`). The other paths are those of `covered-escrow`: after maturity, during an auction, or once there is no debt.
- **A closer earns a fee.** A caller who is neither the borrower nor the buyer gets 0.10% of the debt, paid only from the buyer's cash above the debt: 0.8502451 on a debt of 850.2451447. A closer that cannot receive it yet is owed it, and the closing still goes through.
- **New views and one new call.** `deposit()` and `ceiling(shares)` read the deposit and the ceiling; `owed()` shows cash the escrow owes a closer. `release()`, open to anyone after closing, takes out what Blend now lets out and pays the closer first.

## Every hard case, with the result

Each case is a test in `gates/src/working.rs` and runs the pinned Blend files. 1,000 shares, 850 borrowed, 855 locked, due in 30 days, unless the row says otherwise. "Worse than today" compares with `covered-escrow`, where the same 855 waits in the escrow.

| Case | Result | Worse than today? | Test |
|---|---|---|---|
| The borrower repays after 30 days, pool 80% lent | The deposit grew from 855 to 858.3202647, about 4.7% a year. The debt grew from 850 to 854.5750983, about 6.5% a year. The buyer gets 858.3202647. | No. Today the buyer gets 855. | `working_repay_returns_the_deposit_with_its_interest` |
| Take-back of 6 shares, 10 days in | A stranger closes before maturity, signing only its own call and bringing no cash. Debt 850.2451447, fee 0.8502451, buyer keeps 3.9064805 and the 994 shares left. | The buyer pays the fee. Today, after a take-back, a stranger must wait for maturity. | `working_take_back_lets_a_stranger_close_before_maturity_for_a_fee` |
| Take-back of all shares, closed by a classic account with no trustline for the cash | The closing goes through and the fee of 0.85 is recorded as owed. The buyer collects its 4.15 at once; the closer gets its fee once it has a trustline, through `release()`. | Only the fee. | `working_closer_without_a_trustline_is_owed_its_fee` |
| Take-back of all shares at 100% utilisation | The loan closes and no cash leaves the pool: Blend takes the repayment out of the deposit itself. The other 5 of the deposit, and the closer's 0.85, wait until a lender brings cash. | Yes, the buyer waits for its 5. Today it gets them at once; the test runs both. | `working_full_utilisation_closes_and_the_rest_waits_for_cash` |
| The borrower repays at 100% utilisation | The buyer gets 850 at once and the other 5 after a new lender arrives. | Yes, the same wait. | `working_repay_at_full_utilisation_pays_the_rest_later` |
| The issuer freezes the escrow's shares | Not closable by a stranger before maturity. At 30 days a stranger closes from the deposit. The buyer gets 3.4194417 at once and the 1,000 shares once the freeze is lifted. | Only the fee. | `working_issuer_freeze_closes_after_maturity_and_the_shares_wait` |
| Share price 0.90, a bidder takes half the NOTE early in the auction | A stranger closes from the deposit with no cash. The buyer gets 429.57493 and 752.5 shares. | No. | `working_partial_liquidation_settles_from_the_deposit` |
| A bidder takes 99% of the NOTE late in the auction | Blend will not let the deposit out while the auction lives (error 1212), and the rest must be filled with cash. A closer with no cash is refused (`TopupTooLow`). One that fronts 10 gets all 10 back from the deposit, plus the fee. | Yes, somebody must front the bid. Today the escrow's cash pays it. | `working_late_fill_needs_the_closer_to_front_the_bid` |
| The pool is frozen while an auction of the whole loan is live | Blend will not delete the auction, so the cover fills it at its whole bid. The closer must front it: 900 in the test. It gets 900 back plus the fee; the buyer gets 4.1499295 and the 1,000 shares. | Yes, somebody must front the debt. Today the escrow's cash pays it. | `working_frozen_pool_live_auction_needs_fronted_cash` |
| A planned default empties Blend's backstop and the rest of the loss reaches the lenders | The buyer is now one of the lenders: its deposit falls from 855 to 701.9818462, below the debt of 850.0154538. Nobody can close without bringing the difference, and nothing pays them for it. | Yes. Today the same loss leaves the escrow's cash untouched (`planned_default_empties_backstop_and_open_covered_loans_still_close`). | `working_pool_loss_reaches_the_deposit` |
| 64 random loans: reserves from the ceiling to 200 above it, a pool 0% to 80% lent, 0 to 29 days, drained to 100% or not, and four endings | Every loan closes with no debt and no NOTE left, no closer brings cash, and once cash is back every stroop of the deposit is paid out: to the buyer whole on a repayment, or split between the debt, the fee and the buyer. A deposit that leaves in two parts can lose up to 2 stroops to Blend's rounding. | | `working_every_ordinary_ending_accounts_for_the_deposit` |

The 64-loan row is the property test; the ceiling check above is the other one. Unit and property tests of the ceiling and the fee are in `contracts/working-escrow` (`cargo test -p working-escrow`). Run the gate tests with `cargo test -p gates working::`.

## Two loans on testnet

On 29 December 2026 we deployed a practice market whose cover runs this escrow (`MARKET=working NETWORK=testnet bash scripts/open/deploy.sh`), and ran two loans in it with `NETWORK=testnet bash scripts/open/working-loans.sh`. Each loan pledged 10,000 test shares, borrowed 8,000 test dollars and locked 10,000, due in a day. The market is in [`deployments/working.json`](../deployments/working.json) and the loans, with every transaction, in [`deployments/working-loans.json`](../deployments/working-loans.json). The app shows the market at `/app?market=working`, a page of its own that the menu does not link.

| Loan | Result |
|---|---|
| All the shares were [taken back](https://stellar.expert/explorer/testnet/tx/698fb597ac76b86d089552bd00ec35a761c7bcff45483bd278abdffe061969d0) at 13:15:36 UTC, 85 seconds after the [draw](https://stellar.expert/explorer/testnet/tx/5b98a5791854a6cb8419badf91bd25ee855ad164cade6e30abe94fe877487b0b) | 40 seconds later a third account [closed it](https://stellar.expert/explorer/testnet/tx/7ae693977b030ecfbac483a6aad06cf810e75978b5f7dd6ae8f6aaa165e701cf) with no money of its own, almost a day before it was due, and was paid a fee of 8.0000003. The deposit of 10,000 paid the debt; nothing was left in the pool. The buyer [collected](https://stellar.expert/explorer/testnet/tx/6e06a5569cabb4f9c5df2d9321233ea6c3422054b75ee79616235fd01d9ef7c6) 1,991.9996819 and no shares. |
| The borrower [repaid](https://stellar.expert/explorer/testnet/tx/5ed3804c307215a9b76cf4e9f9e52180a1b8d4adf10284f0e44d6c81099537c6) at 14:18:36 UTC, an hour after the [draw](https://stellar.expert/explorer/testnet/tx/dd605d5546cb0899110e65dafbd933c06ea1194a62ce5e45ad6ca01183f88801) | The buyer [collected](https://stellar.expert/explorer/testnet/tx/23125bf28b3fea75af5dcb853514896a91683a68b8d54827934e22db420f79aa) 10,000.0000040. |

**Why the second loan earned almost nothing.** The practice pool also holds 20,000,000 test dollars that our desk lent it when the market was set up, so one 8,000 loan used about 0.04% of it, and Blend's rates at that use are close to zero. The rates in the table above come from the test pool at 80% lent, not from testnet.

What we set ourselves: every account, the shares, the test dollars, the price of 1.00 and the desk that stands in for the issuer. The borrower asked for the take-back and the desk carried it out. The closer needed a trustline for the test dollar to be paid; the script adds one first.

**A first deployment found a fault.** The market deployed first that day (its record is `deployments/working.json` as of commit `dd5861f`) ran an escrow that paid the closer's fee with an ordinary transfer. Its closer had no trustline for the test dollar, and every closing it tried was refused in simulation with error 13 of the cash token, its missing-trustline error; nothing was sent. The same test run against that escrow file fails with the same error. Its one loan, whose shares were taken back, is still open there. The escrow now owes such a fee instead (`working_closer_without_a_trustline_is_owed_its_fee`), and the market above was deployed again with it.
## What the numbers say

The panel's figures were "about 11.1% to 7.4% a year" for the borrower and "2.26 to 1.25" in cash per USDC lent. We checked them.

**They hold as arithmetic, on the panel's own assumptions.** It took Blend's borrowing rate as 5%, 80% of the pool lent, a 10% backstop share, and our example fee of 6% a year on an 860 reserve:

- Today the borrower pays 5% to the pool and 6% x 860 / 850 = 6.07% to the buyer: 11.07%.
- With the cash in the pool the buyer earns 5% x 0.80 x 0.90 = 3.6% from Blend. To earn the same 6% it needs only a 2.4% fee, 2.43% of the loan, so the borrower pays 7.43%.
- Cash per USDC lent today: 1 / 0.80 = 1.25 supplied by lenders, plus 860 / 850 = 1.01 locked by the buyer: 2.26. With the cash in the pool the buyer's deposit is part of the 1.25.

**Two corrections.**

- Our pages call 5% a *lending* rate ("Lending the same cash at 5%" in [the economics page](ECONOMICS.md)), not a borrowing rate. In the test pool at 80% lent, the measured rates were 6.5% to borrow and 4.7% to lend. With those, the borrower pays 6.5% + 6.07% = 12.6% today and 6.5% + (6% - 4.7%) x 855 / 850 = 7.8% with the cash in the pool. The fall is larger, about 4.8 points instead of 3.6: in both cases it is the buyer's lending income, passed on.
- 2.26 and 1.25 are averages that count the pool's spare 20%. Per loan, one more covered loan today ties up 860 locked plus 850 lent out of the pool, about 2.0 per USDC lent. With the cash in the pool the buyer's 855 deposit funds the 850 itself: about 1.0.

The rates come from the test pool's settings (`gates/src/fixture.rs`), not from a real pool, and the 6% fee is ours, not a market price.

## What could go wrong that the panel did not list

- **The buyer becomes a lender and shares the pool's losses.** The panel said so; the test puts a number on it. In our planned default the deposit lost 17.9%; the plain lenders of the matching `covered-escrow` test lose 18%. Then the deposit no longer covers the debt, and the loan stays open until somebody adds the difference. The buyer would, to get the shares, but it is no longer protected from the pool.
- **Blend locks the deposit during a live auction** (error 1212). Whenever the cover must fill the escrow's auction, in a frozen or iced pool or after a late bid, a closer must bring the cash first. Without one, the loan waits and the debt grows. With `covered-escrow` the locked cash pays.
- **At 100% utilisation the buyer's spare cash waits.** Closing still works because the repayment and the withdrawal cancel out. Only the part above the debt waits, and so does the closer's fee. A closer is paid later, which weakens its reason to close when the pool is busiest.
- **A small take-back must not let strangers close.** If any take-back allowed it, the issuer taking one share would let anyone close and hand the borrower's other shares to the buyer for the debt. The escrow allows it only once the shares left would not carry the debt, the same point at which a fall in their price would allow a liquidation.
- **The escrow now reads a price.** `open` and the take-back rule read the pool's price feed, and fail `NoPrice` without one. `covered-escrow` never reads a price. The other ways to close do not need it.
- **The pool's limits apply.** Not tested: a cash reserve at its supply cap would refuse the deposit and so `open`. If the pool pays BLND rewards on deposits, they build up for the escrow, which has no call to collect them.
- **A fee can block a closing if it is paid the plain way.** Our first testnet deployment paid the closer with an ordinary transfer. The closer was a new account with no trustline for the test dollar, and every closing it tried was refused in simulation with error 13 of the cash token, the number of its missing-trustline error. The escrow now records the fee as owed instead, and the buyer is paid the rest (`working_closer_without_a_trustline_is_owed_its_fee`).
- **Rounding.** A deposit that leaves Blend in two parts can come back 1 or 2 stroops short.
- **The lenders.** A covered loan today brings 850 of new cash into the pool when it closes by settlement; with the deposit netted, none arrives. At 100% utilisation the other lenders stay where they were instead of getting 850 to withdraw.

## Limits

- Local tests and two testnet loans, all on pools of our own. The rates depend on the pool's settings and use; on testnet our own large deposit kept them near zero.
- It is a test contract on a test branch. It has had no review apart from these tests.
- The 0.10% fee is a choice, not a measured incentive.
