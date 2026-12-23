# Buyer-funded loans

An optional second kind of loan. The covered loan, where any lender can fund the loan, stays the main product. This one is close to a direct loan by an approved buyer, and a direct loan would pay that buyer more. What is different: the cash is proven in advance, anyone can close the loan, and if the issuer freezes or takes the shares held for the loan, the buyer has its money back by a fixed date. A block on the buyer's own account is not covered.

**Status.** Local tests only, on the pinned Blend v2 files. Test assets, no outside audit, no real buyer or issuer, and nobody has agreed to be a guarantor. Nothing here is on a public network. A firm promise to buy may be a regulated product.

## How it works

1. **Open.** One transaction, signed by the buyer, the borrower and the guarantor. The buyer's 805 USDC goes into a Blend pool that lists only USDC, as collateral of an escrow made for this loan. The escrow borrows 700 against it for the borrower. The borrower's 1,000 shares wait in the escrow and never enter Blend. The borrower receives 659.05: 700 less a deposit of 35 and prepaid pay. The loan needs a live share price and can be at most 70% of the share value.
2. **Repay.** The borrower pays the debt until somebody closes the loan, also after the due date. It gets back the shares, the deposit and the unused pay.
3. **Close.** Anyone can call `settle`, without a signature, once the grace day after the due date is over, any share is missing, or the debt reaches 90% of the share value. The buyer's cash repays the debt. No share moves.
4. **Divide.** `finish` uses a price published after the closing. The buyer gets shares worth its cost plus 2%, the borrower keeps the rest. If the price is outside the feed's band at the deadline, the shares are divided at the edge of the band. Before the deadline the same call only records the edge. With neither a price nor a price outside the band at the deadline, `finish` waits one more day, then uses the recorded edge, or the opening price if nothing was recorded. A reading from before the closing never counts, so for a day after the closing nothing outside the band is recorded.
5. **Deliver or pay.** The guarantee is cash kept in this loan's escrow. If the escrow cannot send the buyer's shares by the deadline, because the issuer froze or took them, the guarantee pays the buyer's cost for the missing part, up to its size. The guarantor then owns the claim on those shares. If the shares are there and only the buyer's own account cannot take them, the guarantee stays for 30 more days and then goes back to the guarantor. The buyer keeps its claim on the shares.
6. **Pay out.** Anyone can call `pay_out`. One blocked party holds up nobody else.

**Leaving Blend early.** `leave_blend` repays Blend out of the buyer's cash and keeps the rest in the escrow. The loan goes on: the debt stands still, and the buyer and the guarantor earn their agreed pay out of what the borrower prepaid. The buyer can do this at any time. Anyone can do it, without a signature, once the pool is a risk to the buyer: it is on ice or frozen, interest has used up most of the cushion between the deposit and the debt, or a defaulted debt sits on Blend's backstop. **Somebody has to make this call**, see the first limit.

`standby-escrow` holds one loan. `standby-factory` deploys the escrows and keeps the list that `issuer-controller` reads. `standby-desk` makes the calls of step 1 in one transaction. No existing contract was changed.

## Who gains and who loses

USDC, before network fees. 1,000 shares, loan 700, buyer cash 805, guarantee 700, deposit 35, due in 30 days, one day of grace, seven days to deliver. Shares count at the stated price, 1.00 where none is given. In the price rows the borrower's figure leaves out its own market loss on the shares.

| Ending | Borrower | Buyer | Guarantor |
|---|---:|---:|---:|
| Repaid on day 30 | -6.06 | +4.60 | +1.15 |
| Repaid on day 3 | -0.61 | +0.46 | +0.12 |
| Repaid on day 30, 10,000 of outside cash in the pool | -6.46 | +4.60 | +1.15 |
| Not repaid, price 1.00 | -19.57 | +18.06 | +1.19 |
| Price 0.77 on day 10 | -15.24 | +14.76 | +0.38 |
| Price 0.65 on day 10 | +9.05 | -9.54 | +0.38 |
| Price 0.50 on day 10 | +159.05 | -159.54 | +0.38 |
| Frozen for good | -340.95 | +4.76 | -664.13, with a claim on 678.62 shares |
| All clawed back, full guarantee | -340.95 | +1.53 | -660.69 |
| All clawed back, half guarantee | -340.35 | -309.94 | -349.81 |
| All clawed back, no guarantee | -339.76 | -660.35 | 0 |
| A quarter clawed back | -265.24 | +14.76 | +0.38 |

- The buyer earns 4.60 on 805 for 30 days, about 7.0% a year. About 2.77 of it is Blend interest and about 1.83 comes from the borrower. If Blend pays more than the agreed rate, the buyer keeps the extra.
- The borrower pays about 11.2% a year on the cash it received (6.06 on 659.05 for 30 days).
- The loan ties up 1.15 of cash per 1 borrowed without the guarantee and 2.15 with it, before the pool's backstop.

Each row is checked to the cent in `gates/src/standby.rs` (`TABLE`).

## Limits

- **The buyer can lose most of its cash through other loans in the pool, within days, and the guarantee does not cover this.** Anyone can join the pool. In a local test a stranger borrowed to the limit, let its own position be auctioned after about three days, bought it for nothing from a second account, and left the debt to Blend's backstop. After the next auction Blend spread the rest over all lenders, and the buyer's 805 was worth less than 100. It works only if nobody else bids for about 33 minutes at a time, but a small pool of its own may well have no other bidders. Calling `leave_blend` with the backstop's address after the default and before the loss is spread saves the whole deposit (`a_loan_leaves_blend_before_a_strangers_default_is_spread`). In that test the time between the two was one auction of 401 ledgers. With an almost empty backstop there may be no such time. So a live market needs a keeper that watches every position in the pool, takes part in auctions and calls `leave_blend` early, and a backstop larger than the largest outside loan.
- **The borrower's interest is not fixed while the loan is in Blend.** Others who borrow the pool empty push the rate up for everyone, and a debt that grows can reach the 90% line sooner. `leave_blend` stops this too, and it opens to everyone once interest has used up about half of the cushion.
- **The guarantee covers the buyer, not the borrower's surplus.** It ends at delivery: an issuer can still claw back shares from the buyer's own wallet. Taking back even one share lets anyone close the loan early.
- **It does not cover a price fall.** See the rows at 0.65 and 0.50.
- **An independent guarantor would carry the risk that issuer and buyer act together.**
- **A block on the buyer's own account is not covered.** If the shares are in the escrow and the buyer's account cannot take them, the guarantee waits until 30 days after the deadline and then goes back to the guarantor. The buyer has no cash and no shares then, only its claim on them. It can name another approved receiver at any time. The contract cannot pay here: a buyer that deletes and reopens its trustline looks the same as a buyer the issuer blocked, and could sell fallen shares at cost. An issuer could do the same harm after delivery, by freezing the buyer's wallet.
- **The buyer's share trustline needs the largest limit.** Anyone with approved shares can fill a small limit, and the delivery then fails. The buyer has the same 30 days to raise it.
- **The pool can run short of cash** if other loans in it are left unhealthy, or after a loss as above. The close also needs cash if an outsider filled only half of an old auction on this loan, because it then took more of the deposit than of the debt. Closing may use the deposit and the unused pay, never the guarantee. If that is not enough, `settle` fails with `NeedCash` until someone sends USDC to the escrow. What the close does not need goes to the buyer, so the buyer is the one to send it. Until then the buyer gets neither shares nor cash. Cash left in Blend is paid out once the pool has it, less any loss Blend spread.
- **A live Blend auction in a pool that is on ice or frozen delays the close** until the auction is 500 ledgers old, about 42 minutes. `repay` and `leave_blend` wait too. An outsider can then delete it and start the next one first, so the wait can repeat. The first of the three calls to get in ends it. Interest alone starts an auction only long after `leave_blend` opened to everyone. If an outsider buys the position first, the borrower still owes its whole debt, and the buyer bears what the outsider gained.
- **The pool's admin can change its settings**, so a real market needs an admin that cannot.
- **Shares are priced in dollars and one USDC counts as one dollar.**
- **Somebody has to call `finish` every day after a closing** until the shares are divided. The first good price then divides them at once. If nobody does, an old record or the opening price can decide a day after the deadline although newer good prices came and went, and one side loses the difference. The feed reports a price outside its band for 24 hours after its last reading. A caller can also hide the feed from `finish` by calling it from about 98 nested contracts, but that decides nothing until a day after the deadline, and only if nobody called it normally before.
- **Outside the band the loan uses the band's edge, not the real price.** With the planned band, 40% down and 10% up from the feed's first price, a deeper fall is the buyer's loss. While the loan is open, a price outside the band closes nothing early.
- **With no price at the deadline, the guarantee pays one day after it** instead of at the deadline.
- **The feed needs fewer sources that answer directly than its required minimum.** Otherwise a deeply nested call can change its price.
- **Storage lasts 90 days without use.** After that, the next transaction must restore the entries first. This was tested only in the test host, not on a network.
- **Smallest loan:** Blend refuses a deposit below 1 USDC in the test pool.
