# Buyer-funded loans

An optional second kind of loan. The covered loan, where any lender can fund the loan, stays the main product. This one is close to a direct loan by an approved buyer, and a direct loan would pay that buyer more. What is different: the cash is proven in advance, anyone can close the loan, and if the issuer freezes or takes the shares held for the loan, the buyer has its money back by a fixed date. A block on the buyer's own account is not covered.

**Status.** Five loans ran on public testnet on 26 December 2026, on the pinned Blend v2 files, in a separate pool. Test assets, our own accounts in every role, no outside audit, no real buyer or issuer, and nobody has agreed to be a guarantor. A firm promise to buy may be a regulated product.

| Loan | What happened | Change in the buyer's balance | Transaction that decides it |
|---|---|---|---|
| S1 | repaid | +0.0051316 USDC | [repay](https://stellar.expert/explorer/testnet/tx/ecc6baa43fa9d2c5c68f714159be1c84194c1eec86b0ff98a8546c29734e27b9) |
| S2 | shares frozen, guarantee paid | +0.0061042 USDC | [guarantee used](https://stellar.expert/explorer/testnet/tx/54a548e5cc978738d51bf037b2ddfcea9134150de30ff24e5d40a96a95972ae4) |
| S3 | shares taken back, no guarantee | -664.975591 USDC | [taken back](https://stellar.expert/explorer/testnet/tx/883d08b4dee7f0b782ebbf891b50d89b3e97fef5b23ba65a13008e2197f3da24) |
| S4 | not repaid, divided at the next daily price | -664.9778234 USDC, +650.1369535 shares | [divided](https://stellar.expert/explorer/testnet/tx/ed52af520fe11f12bf16ddf80560e26846c11ffb17a47d022e51563abd529792) |
| S5 | taken out of Blend after a price fall in the pool, then not repaid and divided | -664.9712429 USDC, +650.1300688 shares | [left Blend](https://stellar.expert/explorer/testnet/tx/f0e60b4fb01e3d5fc7c7b4f7b7d86f7f02d0fc5b17be55a9ecd041a6f2f66af1) |

Network fees are left out. No loan was open for more than 5 hours, so the buyer earned very little. In S2 the issuer [froze](https://stellar.expert/explorer/testnet/tx/373a6bdf1f597bf9d93e41cad83033fc9ad6527dbd44657ef84bab276d4832de) the shares and a separate account of ours [closed the loan](https://stellar.expert/explorer/testnet/tx/0aece726710dd8e7956b0917fbab657b25323c27042d452d2e38b01dcece56fb). In S5 we made the price of a test token fall, and another of our accounts took the buyer's cash out of Blend 17 ledgers after the auction began. The auction was then [filled](https://stellar.expert/explorer/testnet/tx/efaa379d2e548f6cbc73ae1eb35d9284ecb35af9895f613598447250c18aafad) and left no debt behind, so this run does not show the loss described below.

Check it with Python 3 and stellar-cli 30.0.1: `python3 scripts/standby/verify.py verify deployments/runs-standby/testnet-20261226120059-9128dc`

Two of these transactions, the [listing of the test token in the pool](https://stellar.expert/explorer/testnet/tx/00fbe3451541c305045e3b8b9b4ab24e5030ab6d4646ff4aceff81be14bf89b9) and the [closing of S3](https://stellar.expert/explorer/testnet/tx/0f17840780df43e7d8a13e7d0edd133eac17b079178525ff8c07c5a2993e87a5), went through, but timeouts lost our copies of their receipts. We fetched both from the network again after the last loan was paid out. The check compares every receipt with the network. The raw working journal of the run stays out of the repository, because it holds folder paths of our computer.

**This loan depends on somebody acting in time.** `scripts/standby/watch.sh --send` does it in one pass when somebody runs it. No service runs it all the time today, and a live market must not open without one.

| Who | How fast | Otherwise |
|---|---|---|
| Anyone running a watcher, above all the buyer: call `leave_blend` for every loan when Blend starts an auction on any position in the pool | Within 200 ledgers, about 17 minutes. Look every minute | **The buyer can lose most of its cash.** In a local test 805 USDC became 81. The guarantee does not cover this |
| Anyone: call `finish` on a closed loan | Once a day until the shares are divided | An old price can divide them. In a local test the buyer got 729 shares instead of 438, at the borrower's cost |

The buyer can remove the first risk by calling `leave_blend` itself, even right after the opening. It still earns the agreed pay and gives up only what Blend might pay above that.

## How it works

1. **Open.** One transaction, signed by the buyer, the borrower and the guarantor. The buyer's 805 USDC goes into a Blend pool that lists only USDC, as collateral of an escrow made for this loan. The escrow borrows 700 against it for the borrower. The borrower's 1,000 shares wait in the escrow and never enter Blend. The borrower receives 659.05: 700 less a deposit of 35 and prepaid pay. The loan needs a live share price and can be at most 70% of the share value.
2. **Repay.** The borrower pays the debt until somebody closes the loan, also after the due date. It gets back the shares, the deposit and the unused pay.
3. **Close.** Anyone can call `settle`, without a signature, once the grace day after the due date is over, any share is missing, or the debt reaches 90% of the share value. The buyer's cash repays the debt. No share moves.
4. **Divide.** `finish` uses a price published after the closing. The buyer gets shares worth its cost plus 2%, the borrower keeps the rest. If the price is outside the feed's band at the deadline, the shares are divided at the edge of the band. Before the deadline the same call only records the edge. With neither a price nor a price outside the band at the deadline, `finish` waits one more day, then uses the recorded edge, or the opening price if nothing was recorded. A reading from before the closing never counts, so for a day after the closing nothing outside the band is recorded.
5. **Deliver or pay.** The guarantee is cash kept in this loan's escrow. If the escrow cannot send the buyer's shares by the deadline, because the issuer froze or took them, the guarantee pays the buyer's cost for the missing part, up to its size. The guarantor then owns the claim on those shares. If the shares are there and only the buyer's own account cannot take them, the guarantee stays for 30 more days and then goes back to the guarantor. The buyer keeps its claim on the shares. So the guarantor's risk can last 30 days beyond the deadline without extra pay, and the buyer can choose that by lowering its own share limit. If the issuer freezes or takes the shares in those days, the guarantee still pays. A guarantor should price that in.
6. **Pay out.** Anyone can call `pay_out`. One blocked party holds up nobody else.

**Leaving Blend early.** `leave_blend` repays Blend out of the buyer's cash and keeps the rest in the escrow. The loan goes on: the debt stands still, and the buyer and the guarantor earn their agreed pay out of what the borrower prepaid. The buyer can do this at any time. Anyone can do it, without a signature, once the pool is a risk to the buyer:

- Blend is auctioning somebody's position in the pool. The caller names that account.
- A defaulted debt sits on Blend's backstop. The caller names the backstop.
- The pool is on ice or frozen. If the backstop falls below Blend's minimum, or half of it is queued for withdrawal, anyone can put the pool on ice with Blend's `update_status`.
- Interest has used up about half of the cushion between the deposit and the debt.

If the pool lacks cash at that moment, the debt is repaid and part of the buyer's cash stays in Blend. Anyone can call again, without a signature, until all of it is out. Until then that part shares any loss in the pool.

`standby-escrow` holds one loan. `standby-factory` deploys the escrows and keeps the list that `issuer-controller` reads. `standby-desk` makes the calls of step 1 in one transaction. No existing contract was changed.

### Check the test price source

`scripts/standby/contracts/local_source.wasm` is a test price source: its admin sets the price. The local runs use it for every price, the testnet run only for the test token. Its source is in `scripts/standby/testdata/local_source/`. That crate is outside the workspace, so `make verify` does not build it. From the repository root, with `CARGO_TARGET_DIR` set:

```bash
build=$(mktemp -d)
cp -r scripts/standby/testdata/local_source/. Cargo.lock rust-toolchain.toml "$build"
(cd "$build" && stellar contract build)
cmp "$CARGO_TARGET_DIR/wasm32v1-none/release/local_source.wasm" scripts/standby/contracts/local_source.wasm
```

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

- The buyer earns 4.60 on 805 for 30 days, about 7.0% a year. About 2.77 of it is Blend interest and about 1.83 comes from the borrower. If Blend pays more than the agreed rate, the buyer keeps the extra, but only while the loan is in Blend, and anyone can end that cheaply (see Limits). If Blend's lenders lose cash, the buyer bears it: the borrower never pays more than the agreed rate for it.
- The borrower pays about 11.2% a year on the cash it received (6.06 on 659.05 for 30 days).
- The loan ties up 1.15 of cash per 1 borrowed without the guarantee and 2.15 with it, before the pool's backstop.

Each row is checked to the cent in `gates/src/standby.rs` (`TABLE`).

## Limits

- **The buyer can lose most of its cash through other loans in the pool, within days, and the guarantee does not cover this.** Anyone can join the pool. In a local test a stranger borrowed to the limit, let its own position be auctioned after about three days, bought it for nothing from a second account, and left the debt to Blend's backstop. Blend then spread the rest over all lenders, and the buyer's 805 was worth less than 100. It works only if nobody else bids, but a small pool of its own may well have no other bidders.
  - **The time to act is the first 200 ledgers of Blend's auction, about 17 minutes at 5 seconds a ledger.** Until then a bidder must take over enough debt that nothing is left over (`a_bid_within_200_ledgers_leaves_no_bad_debt`). In that time every loan can leave with all its cash, whatever the backstop holds (`a_running_auction_lets_anyone_leave_blend`). That needs a position that is auctioned soon after it became unsafe: one whose debt has outgrown its deposit already takes part of the pool's cash.
  - **Later may be too late.** With an almost empty backstop, 1,000 tokens or fewer in the review's test, the default and the loss are one transaction (`with_an_empty_backstop_the_default_and_the_loss_are_one_transaction`). A stranger can also take the pool's cash together with the default. Leaving then saves the debt part, and about 96 of the 805 stayed behind in a test until new cash came (`what_the_pool_could_not_pay_follows_later`).
  - **Blend starts no auction by itself.** Somebody has to call `new_auction` when a position becomes unsafe. Between two auctions of the same position the exit is closed too, until somebody starts the next one.
  - **A large backstop only buys time.** Without another bidder, a default of about 9,000 emptied a backstop worth 62,500 in six auctions, about 3.3 hours, and the 805 was worth 132 (`a_small_default_empties_a_larger_backstop`).
- **Anyone can cheaply force every loan out of Blend.** A stranger with a position of 2 USDC, the smallest the test pool allows, gets it auctioned after about four days. That opens `leave_blend` for all loans, and the debt it leaves on the backstop keeps it open, also for loans opened 60 days later (`a_two_dollar_default_opens_leave_blend_for_good`). Nobody loses principal. The borrower stops paying interest, and the buyer loses only what Blend paid above the agreed rate. A higher smallest position in the pool's settings makes this dearer.
- **The borrower's interest is not fixed while the loan is in Blend.** Others who borrow the pool empty push the rate up for everyone, and a debt that grows can reach the 90% line sooner. `leave_blend` stops this too, but it opens to everyone only once interest has used up about half of the cushion. In a busy test pool the debt had grown by about 10% by then, from 700 to 772 in 305 days. The borrower can repay at any time.
- **The guarantee covers the buyer, not the borrower's surplus.** It ends at delivery: an issuer can still claw back shares from the buyer's own wallet. Taking back even one share lets anyone close the loan early.
- **It does not cover a price fall.** See the rows at 0.65 and 0.50.
- **An independent guarantor would carry the risk that issuer and buyer act together.**
- **A block on the buyer's own account is not covered.** If the shares are in the escrow and the buyer's account cannot take them, the guarantee waits until 30 days after the deadline and then goes back to the guarantor. The buyer has no cash and no shares then, only its claim on them. It can name another approved receiver at any time. The contract cannot pay here: a buyer that deletes and reopens its trustline looks the same as a buyer the issuer blocked, and could sell fallen shares at cost. An issuer could do the same harm after delivery, by freezing the buyer's wallet.
- **The buyer's share trustline needs the largest limit.** Anyone with approved shares can fill a small limit, and the delivery then fails. The buyer has the same 30 days to raise it.
- **The pool can run short of cash** if other loans in it are left unhealthy, or after a loss as above. The close also needs cash if an outsider filled only half of an old auction on this loan, because it then took more of the deposit than of the debt. Closing may use the deposit and the unused pay, never the guarantee. If that is not enough, `settle` fails with `NeedCash` until someone sends USDC to the escrow. What the close does not need goes to the buyer, so the buyer is the one to send it. Until then the buyer gets neither shares nor cash. Cash left in Blend is paid out once the pool has it, less any loss Blend spread.
- **A live Blend auction in a pool that is on ice or frozen delays the close** until the auction is 500 ledgers old, about 42 minutes. `repay` and `leave_blend` wait too. An outsider can then delete it and start the next one first, so the wait can repeat. The first of the three calls to get in ends it. Interest alone starts an auction only long after `leave_blend` opened to everyone. If an outsider buys the position first, the borrower still owes its whole debt, and the buyer bears what the outsider gained.
- **The pool's admin can change its settings**, so a real market needs an admin that cannot.
- **Shares are priced in dollars and one USDC counts as one dollar.**
- **Somebody has to call `finish` every day after a closing** until the shares are divided. The first good price then divides them at once. If nobody does, an old record or the opening price can decide a day after the deadline although newer good prices came and went, and one side loses the difference (`an_old_record_decides_if_nobody_calls_on_a_good_day`). The feed reports a price outside its band for 24 hours after its last reading. A caller can also hide the feed from `finish` by calling it from about 98 nested contracts, but that decides nothing until a day after the deadline, and only if nobody called it normally before.
- **Outside the band the loan uses the band's edge, not the real price.** With the planned band, 40% down and 10% up from the feed's first price, a deeper fall is the buyer's loss. While the loan is open, a price outside the band closes nothing early.
- **With no price at the deadline, the guarantee pays one day after it** instead of at the deadline.
- **The feed needs fewer sources that answer directly than its required minimum.** Otherwise a deeply nested call can change its price.
- **Storage lasts 90 days without use.** After that, the next transaction must restore the entries first. This was tested only in the test host, not on a network.
- **Smallest loan:** Blend refuses a deposit below 1 USDC in the test pool.
