# Locked cash that earns while it waits

The buyer's locked cash normally sits idle. This page records a local test in which it is a vault share instead: a token whose balance stays fixed while its dollar price rises. The product contracts and Blend's contract files are unchanged. The cash token was always an address chosen when a market is deployed.

**Status: local tests only, with our own test vault. It is not on testnet, and no real yield token has been tried.**

## What was tested

The pool lends vault shares, and the buyer locks vault shares. Each loan pledges 1,000 fund shares, borrows 850 and locks 860, due in 30 days. The test vault grows at 4% a year, an example rate, and pays from test dollars we put in it. Its price is a clock formula, not computed from the vault's holdings; no loss, fee or withdrawal delay is modelled. No other loan is in the pool, so Blend's interest is about 1% a year. All six tests are in `gates/src/yield_cash.rs`.

| Case | Result | Test |
|---|---|---|
| The issuer takes back all 1,000 fund shares | At 30 days a stranger closes the loan with no money of its own. The debt of 850.7357484 vault shares is paid from the buyer's locked 860. The vault's dollar balance does not change, so nothing had to be redeemed first. The buyer loses those 850.7357484 vault shares and gets no fund shares. It has 9.2642516 vault shares left, worth 9.2947094 dollars. | `yield_cash_take_back_settles_without_redeeming_and_buyer_keeps_the_rest` |
| The borrower repays at 30 days | The buyer gets the same 860 vault shares back, now worth 862.8273972 dollars. | `yield_cash_repaid_loan_returns_the_same_shares_worth_more` |
| The test moves the cash token's price feed up while the fund shares stay at 1.00 | Right after opening, Blend refuses an auction at a price of 1.0058 and accepts one at 1.0059. With the NOTE factor raised to 0.95 and the cash factor to 1.00, it refuses at 1.11 and accepts at 1.12, eight days after opening. With today's factors and the feed following the vault's own 4% a year, Blend refuses at 42 days and accepts at 43. | `yield_cash_price_rise_opens_an_auction_only_past_the_factor_room` |
| The cash token's own issuer freezes the escrow or the pool | Neither a stranger nor the borrower can settle, even bringing the whole debt, and the borrower cannot repay. The debt keeps growing. Once the freeze is lifted, the loan settles from the locked cash. | `yield_cash_token_freeze_blocks_settle_until_lifted` |
| The cash token's own issuer takes back the locked cash | The cover is gone. The loan stays open until somebody else brings the whole debt, and that payer gets nothing back. The buyer then receives the 1,000 fund shares, or nothing if those were taken back too. | `yield_cash_token_take_back_removes_the_cover` |
| The token pays its 4% by growing every balance (a rebasing token) | On repayment the buyer gets 860 and the borrower gets the other 2.8273972. | `yield_cash_rebasing_token_gives_its_gain_to_the_borrower` |

The two cases about the cash token's issuer use an ordinary test asset with freeze and take-back switched on, not the vault share.

Run them with `cargo test -p gates yield_cash`.

## Limits

- **It does not cut the capital.** About 2 dollars still stand behind each 1 borrowed: the lender's and the buyer's. The buyer's dollar earns while it waits.
- **The debt grows with the vault's price too.** The borrower owes vault shares. In the repaid loan, 850 borrowed dollars became a debt of 853.5326878 dollars after 30 days, more than Blend's interest alone. If the fund shares do not rise as well, the loan moves towards an auction.
- **Today's factors leave little room.** An 850 loan can be auctioned after a rise of about 0.59%, and once an auction is live anybody may settle early. At the test's 4% a year, with the fund shares flat, a 30-day loan stays under that limit and one left open for 43 days does not. A longer loan or a faster vault needs a smaller loan or the higher factors above.
- **Higher factors thin the pool's own safety margin.** With both prices at 1.00, today's factors let 1,000 dollars of fund shares carry at most 855 dollars of debt. NOTE at 0.95 and cash at 1.00 let them carry 950, so a smaller price fall leaves the pool short if the locked cash is not there.
- **The cash token adds its own risk.** Its issuer may be able to freeze it or take it back, and a vault can lose money or stop paying out. A take-back of the locked cash removes the protection, as the test shows.
- **Rebasing tokens must be refused.** The contracts do not detect them. Whoever deploys the market has to check.
- **It needs its own pool and price feed.** The feed must follow the vault's price. We have not built one, and we did not test somebody pushing the vault's price up.
- **Signatures are partly mocked.** The take-back test checks the stranger's own signature. The other steps accept every signature.

## Who did it before

Standby capital that earns is not our idea:

- [Cork](https://docs.cork.tech/core-concepts/collateral-asset.md) uses collateral that is typically yield-bearing, and the yield goes to the underwriter.
- [Symbiotic with RedStone](https://resources.symbiotic.fi/closing-the-liquidation-gap-in-onchain-rwa-lending-with-redstone) describes committed liquidation capital that sits in lending markets until it is called.
- [Liquity V2](https://docs.liquity.org/v2-faq/bold-and-earn) pays its Stability Pool a share of borrowers' interest.

Those designs pool the capital, as far as we read them. Here it is locked for one loan before that loan opens.
