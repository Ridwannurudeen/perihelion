# Buyer-funded loans

An optional second kind of loan. The covered loan, where any lender can fund the loan, stays the main product. This one is close to a direct loan by an approved buyer, and a direct loan would pay that buyer more. What is different: the cash is proven in advance, anyone can close the loan, and the buyer has a delivery date or its money back.

**Status.** Local tests only, on the pinned Blend v2 files. Test assets, no outside audit, no real buyer or issuer, and nobody has agreed to be a guarantor. Nothing here is on a public network. A firm promise to buy may be a regulated product.

## How it works

1. **Open.** One transaction, signed by the buyer, the borrower and the guarantor. The buyer's 805 USDC goes into a Blend pool that lists only USDC, as collateral of an escrow made for this loan. The escrow borrows 700 against it for the borrower. The borrower's 1,000 shares wait in the escrow and never enter Blend. The borrower receives 659.05: 700 less a deposit of 35 and prepaid pay. The loan needs a live share price and can be at most 70% of the share value.
2. **Repay.** The borrower pays the debt until somebody closes the loan, also after the due date. It gets back the shares, the deposit and the unused pay.
3. **Close.** Anyone can call `settle`, without a signature, once the grace day after the due date is over, any share is missing, the debt reaches 90% of the share value, or the buyer's deposit has almost stopped covering the debt. The buyer's cash repays the debt. No share moves.
4. **Divide.** `finish` uses a price published after the closing. The buyer gets shares worth its cost plus 2%, the borrower keeps the rest. If the price leaves the feed's band, anyone can record that with the same call, and at the deadline the shares are divided at the edge of the band. If there was neither a price nor a record, the opening price is used one day after the deadline.
5. **Deliver or pay.** The guarantee is cash kept in this loan's escrow. If the escrow cannot send the buyer's shares by the deadline, because the issuer froze or took them, the guarantee pays the buyer's cost for the missing part, up to its size. The guarantor then owns the claim on those shares.
6. **Pay out.** Anyone can call `pay_out`. One blocked party holds up nobody else.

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

- **The guarantee covers the buyer, not the borrower's surplus.** It ends at delivery: an issuer can still claw back shares from the buyer's own wallet. Taking back even one share lets anyone close the loan early.
- **It does not cover a price fall.** See the rows at 0.65 and 0.50.
- **An independent guarantor would carry the risk that issuer and buyer act together.**
- **A buyer that refuses its own shares loses the guarantee**, for example by deleting its trustline. If it deletes and reopens the line, the line is unapproved and looks like an issuer's block, so the guarantor's cash waits. The issuer can end the wait by approving the line, or by freezing or taking the shares, and the buyer can end it by naming an approved receiver. The guarantor cannot.
- **The pool can run short of cash** if other loans in it are left unhealthy for a long time. Closing may then use the deposit and the unused pay, never the guarantee. If that is not enough, `settle` fails with `NeedCash` until someone sends USDC to the escrow. That transfer is a gift to the buyer. Cash left in Blend is paid out later.
- **A live Blend auction in a pool that is on ice or frozen delays the close** until the auction is 500 ledgers old, about 42 minutes. If an outsider buys the position first, the borrower still owes its whole debt, and the buyer bears what the outsider gained.
- **The pool's admin can change its settings**, so a real market needs an admin that cannot.
- **Shares are priced in dollars and one USDC counts as one dollar.**
- **Somebody has to call `finish` when the price leaves its band.** The feed says so for 24 hours after its last reading. If nobody records it, and no later price comes, the opening price is used a day after the deadline and one side loses the difference. A caller can also hide the feed from `finish` by calling it from about 98 nested contracts, with the same result, but only from that day on and only if nothing was recorded.
- **Outside the band the loan uses the band's edge, not the real price.** With the planned band, 40% down and 10% up from the feed's first price, a deeper fall is the buyer's loss. While the loan is open, a price outside the band closes nothing early.
- **With no price at all, the guarantee pays one day after the deadline** instead of at the deadline.
- **The feed needs fewer sources that answer directly than its required minimum.** Otherwise a deeply nested call can change its price.
- **Storage lasts 90 days without use.** After that, the next transaction must restore the entries first. This was tested only in the test host, not on a network.
- **Smallest loan:** Blend refuses a deposit below 1 USDC in the test pool.
