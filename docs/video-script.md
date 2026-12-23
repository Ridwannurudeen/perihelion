# Demo video script — 2 minutes 35 seconds

**Status:** recording script for the 2:35 demo video. Nothing in this file has been recorded yet. The public testnet two-loan lifecycle is pending: the cover, covered escrow and pool governor are not deployed on testnet yet. The NOTE reserve that unlocks `2026-12-26T13:47:55Z` is on the older pool, whose price feed has 7 decimals and which lists the raw shares, so with the frozen contracts it cannot run a covered loan; covered loans will run on a new pool with a price feed of at least 14 decimals (see [README.md](../README.md#known-limits) and [docs/testnet/runbook-dec26.md](testnet/runbook-dec26.md)). Use each outcome only after the corresponding transaction or historical ledger observation has been verified.

**Persistent disclosure (keep visible throughout):**

> Stellar testnet · Test assets · Controlled issuer and prices · Team-funded participants

**Cast and framing:** follow one borrower, one reserve buyer and one distinctive bidder address through the complete story. Use the owner's real voice, preferably at 1080p, and capture actual testnet execution with clear cuts between the different recording dates.

**Rule for every outcome:** every outcome below is marked **Fill from the verified transaction.** Do not show an outcome until the corresponding transaction or ledger observation has been verified. The narration uses the demo preset (20 USDC reserve, 20 GATED collateral, 17 USDC draw, a 1.00 to 0.90 NOTE markdown, a 99% fill and 17,280 ledgers). If the verified run differs, use the verified values on screen; never fill an outcome from an estimate, an old run or a local test presented as testnet.

## 1. The 2:35 script

| Time | Picture | Narration | Outcome to fill from the verified transaction |
|---|---|---|---|
| **0:00–0:13** | Start with the restricted asset, the Blend pool and one simple custody diagram. | “What happens when someone wins a liquidation but the fund issuer won't let them receive the shares? That's a problem for bringing regulated assets into open lending markets.” | **Fill from the verified transaction:** no outcome shown; label the diagram as the arrangement and disclosure bar visible. |
| **0:13–0:30** | Open the first funded escrow. Show the buyer's 20 USDC transfer and issuer approval. | “Perihelion gives each loan its own cash reserve. A buyer commits twenty USDC before the borrower receives anything.” | **Fill from the verified transaction:** the buyer's reserve transfer transaction, the issuer's approval of the escrow, and the funded escrow state, including hashes. |
| **0:30–0:45** | Show the actual transaction movements. Highlight 20 GATED into escrow, 20 NOTE into Blend, 17 USDC into the borrower's account. | “The borrower deposits twenty restricted shares. Blend receives a restricted receipt called NOTE and lends seventeen USDC. The underlying shares stay under issuer control.” | **Fill from the verified transaction:** GATED into the escrow, NOTE supplied to Blend, USDC received by the borrower, and the Blend position, including hashes and amounts. |
| **0:45–0:58** | Execute repayment and reveal the matched balance changes. | “When the borrower repays, the receipt is retired, the shares return to the borrower, and the buyer recovers the reserve.” | **Fill from the verified transaction:** repayment transaction, NOTE burned/retired, GATED returned to borrower, buyer reserve returned, empty Blend position, matched balance changes and hashes. |
| **0:58–1:15** | Open the second loan. Display the controlled NOTE markdown and the separate auction-creation transaction. | “Now we stress the same loan. We move NOTE's test price from one dollar to ninety cents and open a liquidation auction.” | **Fill from the verified transaction:** second loan funding/open transactions, the controlled markdown to 0.90, the separate auction-creation transaction and its hash. |
| **1:15–1:33** | Show the bidder's address and unauthorized TGATE trustline. Show the confirmed 99% fill and resulting collateral and debt positions. | “This bidder has no permission to receive the shares. It can still participate in Blend's auction and take a position, including the associated debt.” | **Fill from the verified transaction:** bidder address, unauthorized TGATE status, confirmed 99% fill transaction and hash, resulting collateral position and debt position. |
| **1:33–1:52** | Show the separate stranger account settling Loan B, with the cover finishing the remaining auction inside settle, then the buyer claiming the GATED left in the escrow within its fair-share cap. Display the empty escrow position, actual buyer expenditure, bidder liability and backstop change. Hold the bidder's unauthorized status on screen. | “A separate stranger account closes the distressed loan, and the cover finishes the remaining auction inside settlement. The buyer claims the GATED left in the escrow, within its fair-share cap. Here is what the buyer spent. Here is the debt the bidder assumed. And here is the amount absorbed by Blend's backstop. The bidder still has zero fund shares.” | **Fill from the verified transaction:** stranger settlement hash and caller (distinct from the borrower, buyer and bidder), escrow's empty Blend position, buyer claim hash with GATED received, USDC returned and the buyer's actual cost within the fair-share cap, actual buyer expenditure, bidder's assumed liability, measured backstop change and the bidder's zero fund-share balance. |
| **1:52–2:10** | Show the testnet run's issuer approval of the same address, redeemer registration, bidder repayment and NOTE withdrawal, ending at the durable pause with no request sent. Cut to the request transaction. | “Only after the issuer approves this address can the bidder register and withdraw NOTE. The testnet run pauses there, before redemption. On the request day the bidder requests redemption. NOTE is burned, and the network records the earliest payout ledger.” | **Fill from the verified transaction:** issuer approval, `register_redeemer`, bidder repayment and NOTE withdrawal hashes, the durable pause state (no request sent), the `request_redeem` hash, burned NOTE balance, `redeem_requested` event and recorded `ready_ledger`. |
| **2:10–2:28** | Cut to the live completion signed by an outsider signer (the holder's key). Show the successful transaction, recorded ready ledger, actual completion ledger and holder balance increase. | “We're back after the required seventeen thousand two hundred and eighty ledgers. The same approved holder receives the underlying shares. The payout matches the contract event and the holder's balance change.” | **Fill from the verified transaction:** `complete_redeem` hash (distinct from the request, signed by the outsider/holder key), recorded ready ledger, actual completion ledger, payout, holder GATED balance increase, `redeem_completed` event and the 17,280-ledger gap. Show both dates on screen. |
| **2:28–2:35** | Return to the public two-loan evidence page. | “Open liquidation. Issuer-controlled delivery. Every transaction is available for you to verify.” | **Fill from the verified transaction:** links to the verified Loan A and Loan B transaction records; do not present a pending page as complete until the evidence exists. |

Total: 13 + 17 + 15 + 13 + 17 + 18 + 19 + 18 + 18 + 7 = 155 seconds (2:35).

**Settlement is by a distinct stranger.** The demo's Loan B flow has a separate `stranger` account, not the borrower, buyer or bidder, call `settle --caller <stranger> --max_topup 0` after the unapproved bidder fills 99% of the decayed auction (`scripts/demo.sh:1175-1176`; fill at `scripts/demo.sh:1108`). The cover finishes the remaining auction inside `settle` through `fill_auction` (`contracts/covered-escrow/src/lib.rs:291-306`, `contracts/cover/src/lib.rs:510-559`), and `make verify-demo` checks `loan_b_stranger_settlement`: the recorded caller, the transaction source and the settle invocation arguments must all match that distinct account (`keeper/src/verify-demo.ts:1679`). Fill the settlement and buyer-claim outcomes from the verified transaction only, and show that transaction's hash and caller.

## 2. The moment that wins the room

At approximately **1:40**, stop switching screens. Hold this information together on one screen:

| Fact | Verified observation |
|---|---|
| Distressed escrow debt | **Fill from the verified transaction** (expected 0 USDC; show only if the verified settlement confirms it) |
| Escrow lending position | **Fill from the verified transaction** (expected Closed; show only if confirmed) |
| Bidder's NOTE collateral position | **Fill from the verified transaction** (expected Positive; show the verified amount/position) |
| Bidder authorized for TGATE | **Fill from the verified transaction** (expected No; show the recorded authorization read) |
| TGATE received by bidder | **Fill from the verified transaction** (expected 0; show the verified balance) |
| Buyer expenditure | **Fill from the verified transaction** (actual confirmed amount) |
| Remaining backstop exposure | **Fill from the verified transaction** (actual measured amount) |

Then say:

> **“The loan is closed. The issuer still controls who gets the shares.”**

That is the moment a non-specialist judge understands what was built. The second emotional payoff is the same address receiving its actual shares after approval and the recorded delay.

## 3. Stronger opening, conditional on execution

Use this opening **only** if the separate freeze experiment succeeds on public testnet and the combined public experiment is actually confirmed. The existing local frozen-escrow test alone (`experiment_a_frozen_escrow_settlement_and_recovery`, `gates/src/audit.rs`) does not establish the proposed third-party testnet result.

If it is confirmed, open the video with the frozen escrow and its confirmed settlement:

> “The issuer froze these shares. Someone who wasn't the borrower just closed the loan.”

Show the authorization record and the transaction-specific result simultaneously. Label the verification date and hash from the public experiment.

## 4. What must stay out of the film

- The local 17.5 GATED payout presented as testnet evidence.
- The historical 4.2925022 USDC buyer expenditure presented as the new demonstration's result.
- An unmeasured estimate of backstop losses.
- A claim that no TGATE has ever entered the official pool.
- A claim that a NOTE holder cannot borrow another asset against its position.
- A claim that the bidder received cash from the fund issuer.
- Fabricated contract rejections or prerecorded terminal output presented as live execution.
- A claim that application-disabled controls represent failed on-chain transactions.
- An unsupported guarantee that every pending redemption will pay its original estimate.

Keep the optional title-mode experiment on the evidence website. It is an excellent second discovery for an interested judge. The premium example is Gate F's two identical initial transfer errors that the independent probe attributed to opposite sides of the transfer; the historical records are in [docs/testnet/gate-f.md](testnet/gate-f.md) (lines 51–75).

## 5. Recording rules and checklist

- **Show only real output.** A reverted call that fails in simulation has no tx hash: show the simulation error name (for example `NotAllowed`, `NotSettleable` or `RedeemTooEarly` #12 as returned) and label it a simulation, not a transaction. Never fabricate a rejection or present prerecorded terminal output as live execution.
- **Every testnet tx hash on screen** must be copied from the actual run or from the recorded `.txs` files. Replace every **Fill from the verified transaction** marker before recording; never use placeholder hashes or short invented hashes.
- **Do not record testnet outcome shots until the market exists on a new pool.** The 26 December pool's price feed has 7 decimals and it lists the raw shares, so with the frozen contracts it cannot run a covered loan; covered loans will run on a new pool with a price feed of at least 14 decimals. Until then, substitute terminal test output labelled **local test**; never present a mocked UI state as testnet execution.
- **Testnet NOTE is an earlier build.** The deployed testnet NOTE (`7ced86fc...`, tx `4af80239...`) predates the repository's `ZeroAmount`/order validation changes in commit `66f94c5` (merged in `35107d3`); it rejects negative amounts but not zero amounts and can check allowance/registration/direction before amount. The cover and escrow still reject zero and negative amounts in their own mint, burn and redemption calls. Do not claim the latest NOTE validation is on testnet.
- **Historical title-mode artwork differs.** The recorded gate (f) run used title-escrow wasm `c4e8da4c...` (matching the fixture at commit `1d751e1`); the current fixture in this checkout is `5d5b2b23...`. Label any historical title-mode footage accordingly; the recorded gate (f) run also predates the current `IssuerUnderwriter` checks.
- **Fixed in core, not yet testnet-deployed:** governor hardening F9–F11 (`297db57`, `b65e977`; tests in `gates/src/governor_attacks.rs`) and the on-ice/frozen auction handling F12 (`ef8c6ef`, `e3407e5`, `9d77bfa`, `a79f62c`; tests in `gates/src/pool_status.rs`) are fixed in this checkout with tests. Do not describe them as testnet-deployed until the deployment succeeds.
- **Redemption is two-step across two dates.** Record `request_redeem` on the request day and `complete_redeem` at least 17,280 ledgers later. Never claim a same-day completion or show the removed one-step `redeem` call. A premature completion is shown only as the labelled `RedeemTooEarly` (#12) simulation with no tx hash; both dates and distinct hashes must be visible.
- **Keeper footage** may show only an actual run from `keeper/` in this checkout. The local long-redemption run (`keeper/test/local/long-redeem.result.md`, tx `4deacd86...`, 17.5 GATED) is local evidence; the keeper is not deployed on testnet.
- **Check the current checkout on recording day** for the latest fixes and update the end card to match what has actually landed. No outside security audit and no human audit have been done.

## 6. Local evidence for reference (not testnet)

These are **local gate-test results** against Blend v2's pinned wasm and the repository contracts, kept here so the recording rules and the evidence boundary remain explicit (tests in `gates/src/audit.rs` and `gates/src/pool_status.rs`); no testnet or mainnet transactions were sent. In the frozen-issuer setup, a third party cannot settle the directly collateralized loan: 850.0004272 USDC debt stays `Open` with 1,000 raw GATED in Blend. The covered loan settles to zero debt while the issuer's revocation keeps 1,000 GATED shares reserved in the escrow; buyer cash recovered is 149.9995728 USDC, and after authorization is restored the buyer claim gets 1,000 GATED. Prompt and delayed no-fill settles leave 0 backstop change (debts 850.0000015 and 850.0004272 USDC; buyers get 149.9999985 and 149.9995728 USDC plus 1,000 GATED); a delayed settle after a 99% outside fill carries 429.2502158 USDC debt, the buyer spends 4.2500022 USDC and gets 995.7499978 USDC plus 10 GATED, the bidder owed 420.7502115 USDC after settlement, repaid it in full, then redeemed 990 GATED, and the backstop change is +4,250,000,000 dTokens; the full-reserve 0.0004272 USDC shortfall (4,272 stroops) rejects 0 and 4,271-stroop top-ups with `TopupTooLow` and succeeds with 4,272; on ice/frozen age 300 fails `AuctionDecaying` and age 500 succeeds (buyer spends 850.0007111 USDC, backstop change 0). The pool is never authorized for GATED and holds 0 raw GATED at every checked stage (1,000 GATED moves borrower to escrow, escrow to cover, cover to bidder). Matched auction positions are 1,000 tokens each with 425.0002136 USDC debt and a 100 USDC extra borrow; the funded mixed-fill test asserts zero and shortfall-1 top-ups fail `TopupTooLow`, exact funding succeeds, and USDC and 1,000 GATED conserve. Tests: `experiment_a_normal_settlement_matched_direct_and_covered`, `experiment_a_frozen_escrow_settlement_and_recovery`, `experiment_b_liquidation_timing_controls`, `experiment_b_insufficient_funding_and_zero_contribution`, `experiment_b_inactive_pool_waiting_periods`, `experiment_c_pool_never_authorized_for_gated`, `experiment_d_matched_auction_positions_and_approval_paths` (`gates/src/audit.rs`), `stranger_settles_intact_direct_escrow_at_exact_maturity_and_buyer_claims_both` (`gates/src/gate_cd.rs`), `funded_mixed_fill_settles_and_reconciles_cash` (`gates/src/pool_status.rs`). The public testnet two-loan lifecycle stays pending. Full local rehearsal and completion evidence (the rehearsal ran on 21 December at commit `9056776` and its run directory was not kept): [docs/local-demo.md](local-demo.md), [docs/testnet/runbook-dec26.md](testnet/runbook-dec26.md), and [keeper/test/local/long-redeem.result.md](../keeper/test/local/long-redeem.result.md).
