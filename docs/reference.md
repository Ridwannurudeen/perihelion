# Reference

The details behind the [README](../README.md): every contract, the loan step by step, the gates, the commands, the file layout and what is mocked. Addresses of the live market are in [testnet/covered-market.md](testnet/covered-market.md).

## Who it is for

- **Holders of gated shares** who want USDC without selling.
- **Issuers** whose shares are pledged but must stay under their approval and take-back rules.
- **Reserve buyers** who lock USDC for one loan and take the shares if it is not repaid.
- **Blend's USDC suppliers**, who need a way to be repaid when the shares are frozen or taken back.
- **The two sides of a share delivery** who want an on-chain record of which side failed (title mode). The desk's admin runs the check, so it is not a neutral verdict.

## Contracts

GATED is a Stellar asset whose issuer has auth required, revocable and clawback set, the flags WTGX and BENJI use on Stellar.

The four that make a covered loan:

| Contract | Path | Role |
|---|---|---|
| Covered escrow | `contracts/covered-escrow` | One per loan. Holds the buyer's USDC reserve and the borrower's GATED. Owns the Blend position. Exits with `repay`, `settle`, `claim`, `cancel`, `withdraw_gated` and `sync_orphans`. |
| Cover | `contracts/cover` | One per market `(pool, GATED, NOTE, USDC)`. NOTE minter. Deploys per-loan escrows, registers them as NOTE holders, mints and burns NOTE, and holds the shared redemption pool. |
| NOTE | `contracts/note` | Restricted token implementing SEP-41 token operations. Transfers only move between the pool and a registered holder. Mint and the direct `burn` entry point require the cover's auth. Its constructor needs no minter auth, so it can deploy before the cover. Its standard token event stream is not yet complete (see known limits). |
| Pool governor | `contracts/pool-governor` | The Blend pool admin for the market. Exposes a small set of bounded admin actions and has no `propose_admin`, so it can never hand the role away. |

Optional parts:

| Contract | Path | Role |
|---|---|---|
| Issuer controller | `contracts/issuer-controller` | Optional one-time handover of the GATED SAC admin role from the issuer to a controller contract: the owner approves or revokes a cover, anyone can authorize an escrow registered by the cover (`cover.is_escrow`), and the owner can call `set_authorized`, `mint`, `clawback` and `set_admin`. `authorize_escrow` works once per escrow; after the owner freezes or authorizes an escrow, only the owner can change it (`ControllerError::IssuerDecides`, 3). Freezes made before the controller took over are not remembered, so repeat each freeze through `set_authorized` before approving the cover. The controller was first run on testnet by `gate_ctl.sh` with a stand-in cover. The covered-market setup in `gate_a.sh` (`MARKET=fresh`, and every local run) makes the controller the shares' admin, as on the live market; the older pool's setup used direct issuer authorization. |
| Title desk | `contracts/title-desk` | Deploys title-mode escrows and runs `deliver`: pull, then probe on failure, in one call. |
| Title escrow | `contracts/title-escrow` | One per title-mode loan. Never holds the shares; is the spender on the underwriter's allowance and moves them to a fixed recipient. |

`contracts/loan-escrow` and `contracts/cover-standin` exist for tests. The first is the comparison: a direct-collateral escrow with raw GATED in the pool, used by gates (c) and (d). The buyer can `cancel` while the loan is `Funded`, recovering the reserve and closing the escrow to future opens. After settlement, `claim` can pay unused cash even when no collateral survives. The second stands in for the cover in the issuer-controller testnet run.

### Experiments

The dealer exit and the valuation guard have run locally only, on no public network. The [guarded price feed](price-feed.md) and the buyer-funded loans ran on public testnet in one run on 26 December 2026, with test assets and our own accounts: [record](../deployments/runs-standby/testnet-20261226120059-9128dc/run.json). `npm run check:public` does not cover that run, it has [its own check](buyer-funded.md).

**Reserve quote.** `contracts/reserve-quote` adds a prefunded, fixed-term compensated quote that the provider can cancel until drawn: the provider commits its reserve to one quote, the borrower draws it in a single atomic call that opens the covered loan, and the borrower pays a stated premium (in our example 6.00% a year on an 860 USDC reserve behind an 850 USDC loan, 4.24 USDC for 30 days) only if the draw succeeds, while the whole reserve stays in the loan's escrow. It is tested by local gate tests with mocked authorization trees (`gates/src/quotes.rs`) and by a full local network run with signed transactions (`scripts/demo-quote.sh`). It also ran on public testnet with our own accounts ([results](market.md)). In the [practice market](#the-practice-markets) every loan a visitor borrows goes through it, whether our program or another person locks the cash. See [pilot.md](pilot.md#2-reserve-provider-decision-sheet) and [ECONOMICS.md](ECONOMICS.md#experimental-quoted-reserve).

**Dealer cash exit.** `contracts/dealer-exit` and `contracts/dealer-holder` let an issuer-approved dealer buy a liquidation bidder's Blend position for USDC without the bidder ever holding NOTE or GATED. Each quote deploys its own minimal holder contract through the deterministic deployer pattern used by `title-desk`, permanently bound to DealerExit, the dealer, the Cover and the quote id, so every quote has a per-quote holder (not a shared holder) for attribution and parallel redemptions. It has no keeper or web integration. Tests are in `gates/src/dealer.rs` (including `happy_path_quote_repays_debt_delivers_note_and_pays_bidder`, `composition_bidder_position_unwinds_to_registered_dealer_under_real_auth`, `two_executed_quotes_support_parallel_same_dealer_redemptions`, `equal_value_cover_request_cannot_cancel_or_complete_quote` and `capped_claim_then_returned_gated_is_swept_to_dealer_once`) plus 3 unit tests in `contracts/dealer-exit`. The holder fixture is `contracts/dealer-exit/testdata/dealer_holder.wasm`; `make verify` rebuilds it and compares it byte for byte. See [ECONOMICS.md](ECONOMICS.md#9-dealer-cash-exit-experimental).

**Buyer-funded loans.** `contracts/standby-escrow`, `contracts/standby-factory` and `contracts/standby-desk` are a second, optional kind of loan, in which an approved buyer's own cash funds the loan through a separate Blend pool. The buyer can lose most of that cash if nobody calls the exit in time. Tests are in `gates/src/standby.rs`. [How it works, who gains and loses, and all limits](buyer-funded.md).

**Valuation guard.** `contracts/valuation-guard` is an optional wrapper that evaluates synthetic, caller-supplied NAV, price observations, market status and dealer capacity before composing into `cover.open_loan`. It is advisory only and can be bypassed: a borrower and buyer can call the frozen `cover.open_loan` directly with their own authorization and skip the guard, and the guard has no recheck when a funded escrow later draws (`direct_cover_admits_while_guard_rejects_impaired_backing`, `draw_is_not_rechecked_after_guard_rejects_closed_market_admission` in `gates/src/valuation.rs`). It does not replace Blend's oracle, which is fixed at pool creation, and it does not change repayment, settlement, claim or redemption paths. It has no keeper or web integration, and the enforced V2 design is unimplemented. Tests are in `gates/src/valuation.rs` (including `guard_admits_healthy_synthetic_inputs_and_composes_open_loan`, `guard_rejects_divergent_quote`, `guard_requires_buyer_and_borrower_authorization`, `guard_rejects_impaired_backing_from_cover`, `repay_completes_after_guard_rejects_closed_market_admission` and `cancel_redeem_returns_note_while_guard_rejects_closed_market_admission`). See [market.md](market.md) for the full limits.

### The practice markets

[The app](https://perihelion.gudman.xyz/app) lets a visitor play every side of a covered loan on public testnet, with a free test account kept in the browser or with Varial (formerly Freighter). It uses two markets that `scripts/open/deploy.sh` sets up. It writes their addresses to `market.testnet.json` and `market.drill.testnet.json` in `web/src/app`, and the setup transactions of both to `open.json` in `deployments`. In a build without the first file, `/app` opens the older borrow page.

| Tab | What a visitor can do |
|---|---|
| [Borrow](https://perihelion.gudman.xyz/app?tab=borrow) | Borrow 10 to 8,000 test dollars for 5 minutes, 1 hour, 1 day or 7 days, up to 80% of the shares put up. Our program locks the cash at once, or the visitor posts an ask and sends its link to another person. Repay, and the shares come back in the same transaction. |
| [Lend](https://perihelion.gudman.xyz/app?tab=lend) | Lend to the pool, and take the money out while the pool has cash. |
| [Back a loan](https://perihelion.gudman.xyz/app?tab=back) | Lock cash for a person's ask or for a loan our program takes, and earn the fee when it opens. Cancel before it opens. Afterwards collect the cash, or the shares if the loan was not repaid. Loans past due are listed here, and anyone can close one without paying. |
| [Issuer](https://perihelion.gudman.xyz/app?tab=issuer) | Freeze the shares of a loan the visitor is part of, lift the freeze, or take the shares back. If another loan is open, the page shows that it was not touched. |
| [My positions](https://perihelion.gudman.xyz/app?tab=positions) | Every loan and deposit, with a transaction link for each step. |
| [Auction drill](https://perihelion.gudman.xyz/app?tab=drill) | On a second market: lower the price of one test loan and start Blend's own auction, or stop the price and see Blend refuse, then close the loan from the locked cash. |

The cover, covered escrow, NOTE, pool governor, issuer controller, reserve quote and Blend are the same builds as in the covered market. Around them stand contracts written for the demo:

| Contract | Path | Role |
|---|---|---|
| Open desk | `contracts/open-desk` | Demo only. Gives out test money, keeps the list of asks, carries out a visitor's issuer orders and plays the side that is missing. It owns the market's issuer controller and issues its test cash. Has no owner, no withdraw and no setter. |
| Drill oracle | `contracts/drill-oracle` | Demo only. The drill market's price feed: 1.00, unless the drill desk sets another price or none inside one of its own calls. The first practice market uses the fixed `contracts/sandbox-oracle`. |
| Drill desk | `contracts/drill-desk` | Demo only. Remembers a lowered or stopped price for one loan for 15 minutes, starts Blend's auction and closes the loan at that price. Has no owner, no setter and no money. |
| Earn oracle | `contracts/earn-oracle` | Demo only. The price feed of a separate practice market whose cash gains value: 1.00 at the start, then up by 4% of that a year with the ledger clock, a rate we chose. NOTE stays at 1.00. Has no admin and no setter. |
| Earn window | `contracts/earn-window` | Demo only. Takes that market's cash and pays plain test dollars at the feed's price, rounded down. It makes the ones it pays. |
| Working escrow | `contracts/working-escrow` | An optional practice market's escrow, not one of the released contracts. A covered escrow that deposits the buyer's cash in the pool while the loan is open and nets it against the debt at closing, so a loss in the pool reaches the deposit. Anyone may close once the issuer took back so many shares that those left would not carry the debt, and a closer earns 0.10% of the debt the closing repays. [Working cash](working-cash.md). |

What the demo does not show:

- **Everything is test money.** We made the shares, the dollars and the price. The faucet tops an account up to 10,000 of each, once a minute, up to 50,000 of each in all.
- **Our program plays the side that is missing.** It provided nearly all of the pool's cash. It is the buyer when no person is, and the borrower when a visitor wants to back a loan and nobody asks.
- **Either side of a loan may give the issuer's order, on that loan only and while it is open.** Either may lift a freeze later too. This is the demo desk's rule, so that a visitor can play the issuer. A real issuer decides alone, and can act on any holder.
- **A drill's price holds only inside that loan's own transactions.** The drill desk sets the price, makes one call to Blend or to the loan, and puts 1.00 back in the same transaction. Every other visitor reads 1.00 throughout. In a real market the price would fall for everyone.
- **Our setup accounts can still sign.** They made the test assets, and nothing on chain stops them from issuing more or acting on a holder. `"locked": false` in the market files says so. `LOCK_ACCOUNTS=1` ends it for good.
- **Two steps have no button.** Bidding in an auction, and exchanging a won receipt for shares after about a day, are recorded in the [covered market](testnet/covered-market.md) only.

### The judge sandbox

[`/try`](https://perihelion.gudman.xyz/try) sets a covered loan beside a comparison loan with the same cash locked, whose buyer pays only in exchange for the shares. That rule is ours, not Blend's. A visitor starts both, freezes the shares and tries to close both. A take-back runs on the covered loan only. The comparison loan's refusal is checked without sending it; once the loan is due, the visitor can record it on chain. This is a market of its own, set up by `scripts/sandbox/deploy.sh`, which writes `market.testnet.json`. Without that file there is no `/try`. The older borrow page at `/app?view=borrow` uses the same market, and the loan console is at `/app?view=console`.

| Contract | Path | Role |
|---|---|---|
| Sandbox desk | `contracts/sandbox-desk` | Demo only. Plays issuer, reserve buyer and lender. Each visitor gets a covered loan and a direct loan through `loan-escrow` on equal terms. Has no owner, no withdraw and no setter; issuer actions reach only the caller's own loans. |
| Sandbox seat | `contracts/sandbox-seat` | One reserve buyer per visitor, so visitors at the same time do not change each other's escrow address. |
| Sandbox oracle | `contracts/sandbox-oracle` | A fixed price of 1.00, always stamped with the current ledger time. No admin and no setter. |

The other parts are the same builds as in the covered market. `sandbox_wasms_match_release` compares the cover, NOTE, pool governor, covered escrow and issuer controller files with `deployments/release.json`. The direct loan uses a small contract of ours, not a plain Blend position.

## Why the raw shares are not listed on Blend

On a stock Blend v2 pool that lists GATED directly, the issuer cannot stop an unapproved party from taking over the collateral through liquidation. In the test `before_unapproved_filler_wins_and_token_stays_in_pool` (`gates/src/gate_b.rs`), an approved holder supplies 1,000 GATED and borrows 850 USDC. The price is marked down to 0.90 and a liquidation auction opens. A stranger with no GATED authorization fills the auction, holds the GATED position, and borrows 100 USDC against it. The issuer's authorization stops the stranger from withdrawing GATED, and the pool's GATED balance is unchanged, but the collateral position now belongs to the stranger.

The fix is a restricted receipt token as the Blend reserve. The test `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`) shows Blend accepting NOTE as a reserve: the unregistered stranger who fills a liquidation still gets the NOTE position, withdrawal fails, and the pool's NOTE balance is unchanged (this test does not assert the specific error). The `NoteError::NotAllowed` withdrawal error is asserted in `unauthorized_outsider_cannot_register_or_withdraw_note` (`gates/src/attacks.rs:1348-1412`).

## Why the price feed needs 14 decimals

Repeated liquidations can leave a crumb of NOTE, one ten-millionth of a share. With 7 decimals Blend values it at zero and refuses a new auction, so the buyer's cash can stay stuck until the loan is due. With 14 decimals the auction starts, the loan closes and Blend's backstop carries the leftover debt. `cover` refuses a coarser feed. Tests: `coarse_oracle_dust_lock_still_present_on_escrow_directly` and `fourteen_decimal_oracle_lets_dust_auction_restart_and_settle`.

## The covered loan, step by step

1. **Fund.** The buyer and borrower call `cover.open_loan(borrower, buyer, reserve, maturity)`, and both authorize it. The cover checks that it is authorized on GATED, that the pool admin is its configured governor and that the governor guards the cover's own NOTE and cash (`governor.note()` and `governor.cash()`), that NOTE's `l_factor` is zero in the pool, and that the pool's oracle reports at least 14 decimals (`OracleDecimalsTooLow` 15). It deploys a `covered-escrow` for this loan alone, registers it as a NOTE holder, and the escrow's constructor pulls `reserve` USDC from the buyer. Before `open`, the buyer can call `escrow.cancel()` to recover the reserve; the escrow becomes `Settled` and cannot be opened later.
2. **Open.** The issuer authorizes the escrow on GATED. The borrower and the buyer both authorize `escrow.open(collateral, borrow)` for the exact collateral and draw; a borrower alone or a buyer signature for other amounts fails authorization. `open` refuses a loan whose `ledger.timestamp()` has reached `maturity` with `LoanMatured` (21); the buyer can still `cancel` and recover the full reserve. Otherwise `borrow` cannot exceed `reserve`, and NOTE's `l_factor` must still be zero. The escrow pulls the borrower's GATED, the cover mints the same amount of NOTE to the escrow (`mint_for` refuses to mint more NOTE than the GATED the escrow holds), and the escrow supplies the NOTE as Blend collateral and borrows USDC to the borrower in one `submit`. The cover emits `loan_funded` when it funds the escrow; the escrow emits `loan_opened` from `open` (borrower topic; buyer, collateral, borrowed), `loan_cancelled` from `cancel`, and `loan_settled` only from `repay` or `settle`.
3. **Repay.** The borrower calls `escrow.repay(max_amount)` while the loan is `Open`. `max_amount` must be at least the current Blend debt; any excess above the debt is refunded. The escrow sends only the Blend requests it needs (repay if there is debt, delete a live liquidation auction if one exists, withdraw collateral if any remains), burns only the NOTE withdrawn in that call, and sends the buyer's full reserve back to the buyer. If the USDC transfer to the buyer fails (for example, the buyer lowered its trustline limit), the reserve stays in the escrow and the escrow emits `cash_held`; repayment still settles. The escrow tries to return the GATED above orphaned NOTE backing to the borrower. If delivery fails, repayment still settles, emits `borrower_gated_held` and reserves that GATED for the borrower. Once delivery can succeed, the borrower calls `withdraw_gated()`. After a partial clawback, it pays the lesser of the amount owed and the surviving GATED, emits `gated_withdrawn` for the amount paid, and keeps any unpaid amount owed. The borrower has priority over orphaned-NOTE backing, and the buyer's `claim` excludes the reserved amount.
4. **Settle and claim.** On the ordinary path `escrow.settle(caller, max_topup)` repays the whole Blend debt from the escrow's reserve, plus a caller top-up if the reserve is short, deletes a live auction, withdraws and burns the NOTE, and marks the loan `Settled`, all in one call. The caller signs the constant `max_topup`; `settle` checks the expected shortfall (the debt, or the scaled bid on the bad-debt path, minus `usable`) against it first and fails `TopupTooLow` before pulling if it is too low, pulls `max_topup` once, refunds the unused part, checks that the amount really used is within `max_topup`, and refuses to store `Settled` unless the Blend position is empty (`PositionNotEmpty` 20). The borrower may call it at any time. Anyone else may call it while a liquidation auction is live, after maturity, or once the escrow has no Blend debt; otherwise a non-borrower fails with `NotSettleable`. When the loan is debt-free at entry, any GATED left above orphaned NOTE backing is reserved for the borrower through `borrower_gated_held` and `withdraw_gated`, not paid to the buyer. Settlement does not depend on the escrow or cover being authorized on GATED: if the GATED transfer to the cover fails, orphans stay outstanding and the GATED stays reserved in the escrow until a later `sync_orphans` succeeds. A blocked positive transfer in explicit sync returns `SyncBlocked` (9). `claim` is separate: the buyer calls it after settlement to receive the GATED not backing orphaned NOTE plus any cash left in the escrow. If the GATED transfer fails, the escrow emits `gated_held` and keeps the GATED; if the cash transfer fails, it emits `cash_held` and keeps the cash. `claim` can be called again after the issuer or trustline condition is fixed.
5. **Orphaned NOTE.** If an outsider fills part of a liquidation auction, the seized NOTE stays in the pool at the outsider's position. The outsider is not registered with NOTE, so it cannot withdraw the NOTE. Anyone may call `escrow.sync_orphans()` on an `Open` or `Settled` loan (and `repay` and `settle` call the same logic). The escrow computes its orphan count as outstanding NOTE at the cover minus the NOTE it still holds as Blend collateral (rounded up), then transfers up to that amount of GATED to the cover, excluding any GATED held for the borrower. If the transfer succeeds or the backing is zero, it calls `cover.pool_orphans`, which recomputes the orphan count itself, adds the orphans to `pooled_notes` and the moved GATED to `pooled_gated`, and reduces the escrow's outstanding count. If a positive GATED transfer fails (for example, after escrow or cover deauthorization), explicit `sync_orphans` returns `SyncBlocked` (9). `repay` and `settle` tolerate this failure. Orphans stay outstanding and their backing stays reserved in the escrow until a successful sync.
6. **Redemption.** The issuer authorizes the outsider on GATED. The holder calls `cover.register_redeemer(holder)`; the cover checks the issuer's authorization on GATED and registers the holder with NOTE. The holder withdraws the seized NOTE from the pool to its own address. `cover.request_redeem(holder, amount, min_payout)` burns `amount` NOTE immediately, reserves that amount of the pool's unrequested `pooled_notes`, and emits `redeem_requested` (holder topic; amount, `min_payout` and `ready_ledger` data); pending requests cannot exceed `pooled_notes - pending`. After one day of ledgers (17,280 ledgers), anyone may call `cover.complete_redeem(holder)`. It pays `amount * pooled_gated / pooled_notes`, rounded down, where `pooled_gated` is the lesser of the stored `pooled_gated` and the GATED the cover actually holds, and emits `redeem_completed` (holder topic, payout data). The payout must be at least `min_payout` and above zero, otherwise completion reverts and the request stays pending. The completion rate reflects the orphans already synced into the pool and the GATED available at completion. The delay allows impaired loans to synchronize. Completion uses the backing and orphan totals already synchronized. An independent caller can complete a ready redemption before other losses enter the pool. The holder may call `cancel_redeem(holder)` to recover the burned NOTE and free the pending reservation without changing pool totals. It emits `redeem_cancelled` (holder topic, NOTE amount). A new request starts a fresh delay.
7. **Decayed partial fill.** If a decayed liquidation auction is at least 200 blocks old (`ledger.sequence() >= auction.block + FULL_BID_BLOCKS`), NOTE collateral remains, `kept` (remaining NOTE collateral in underlying units, rounded up) is below the original collateral amount, debt exceeds `buyer_cap = min(reserve, reserve * kept / collateral_amount)`, and the auction lot covers all remaining NOTE bTokens, `settle` takes the bad-debt path. A younger auction takes the normal path; a mixed early/late fill whose lot is only part of the remaining NOTE also stays on the normal path and asks for a top-up instead of marking the loan settled over live debt. The escrow estimates the decayed bid, checks the expected shortfall (bid minus `usable = min(escrow cash before the pull, buyer_cap)`) against `max_topup` before pulling, pulls the constant `max_topup` once, sends the cover its cash and calls `cover.fill_auction`. The cover fills from its own Blend position and repays any scaled bid in one `submit`, then withdraws the NOTE lot to the escrow in a second `submit` in the same transaction. Blend moves the escrow's residual debt to the backstop. The escrow burns the withdrawn NOTE, attempts to pool orphans, checks that the caller's real spend above `usable` is within `max_topup`, refunds the unused `max_topup`, and only marks the loan `Settled` if its Blend position is empty (`PositionNotEmpty` 20). The buyer pays at most `usable` (measured on the escrow's cash before the pull) and never receives the caller's top-up; the rest of the reserve is returned on `claim`. A qualifying cover fill from block 400 has a zero bid. The cover sends no repayment request, the buyer pays nothing for the kept NOTE, and the backstop absorbs the remaining debt. Tests: `young_second_auction_never_settles_over_locked_note`, `settle_topup_auth_survives_decaying_bad_debt_bid` (`gates/src/covered.rs`), `deterministic_young_second_auction_never_settles_over_locked_note` (`gates/src/invariants.rs`).
8. **Governor.** The pool's Blend admin is the `pool-governor`. Its owner can take the admin role (`accept_admin` cancels queued reserve updates for the listed assets, NOTE and cash; a queued first listing of any other asset survives; it refuses a different pool from the stored one with `PoolAlreadySet` (6), refuses a pool that already lists any asset other than NOTE or cash with `UnsafeReserve`, and refuses a pool whose listed NOTE already has nonzero `l_factor`), queue reserve updates, cancel queued updates, update pool parameters, set emissions config, and set status, but only to active status 0. `queue_set_reserve` refuses every asset except NOTE and cash with `UnsafeReserve` and rejects any NOTE config with `l_factor != 0`; once NOTE is listed, its changes are limited to `supply_cap`, `enabled` and a higher `c_factor`; listed cash `c_factor` and `l_factor` stay level or rise, `max_util` stays level or falls, and `util`, `r_base`, `r_one`, `r_two`, `r_three`, `decimals` and `index` stay equal, because Blend resets `ir_mod` when `util` or the rates change; `reactivity` never changes because it controls how fast a high `ir_mod` falls; and `update_pool` lets the owner lower `backstop_take_rate` or `min_collateral`, or raise `max_positions`: a rise in `backstop_take_rate` fails `UnsafePoolConfig`. Check cash `util`, rates and `reactivity` before listing cash on a fresh pool, since they can never change after listing. After handover, read the pool's `queue_set_reserve` events, call `cancel_set_reserve` for every asset other than USDC and NOTE, and confirm the reserve list is exactly USDC and NOTE before funding. The governor takes `owner`, `note` and `cash` in its constructor and exposes `note()` and `cash()` getters that the cover checks in `open_loan`. It has no `propose_admin`, so it can never hand the role to another address.
9. **Pool status and live auctions.** If the pool is moved on-ice or frozen while a loan has a live liquidation auction, Blend refuses to delete the auction and blocks repay and withdraw. For ordinary exits `repay` and `settle` clear it in phases: up to block 200 the cover fills the auction at the whole bid; 201 to 499 on ice or frozen the call fails `AuctionDecaying` and waits; 500 and after `del_auction` removes the stale auction and the loan exits at the full debt. On an active pool the normal delete path is used at every boundary. A qualifying bad-debt fill can use the zero bid from block 400. Ordinary exits on ice or frozen still wait during 201–499. A new auction's block is one ledger ahead, so on ice or frozen the same-ledger cover fill fails as a host invalid-action error without changing state and succeeds one ledger later; a partial-percent auction on ice or frozen needs a one-stroop margin above the rounded debt to repay.

### Loan lifecycle

```mermaid
stateDiagram-v2
    [*] --> Funded: open_loan reserves buyer USDC
    Funded --> Settled: buyer cancel returns reserve
    Funded --> Open: issuer authorizes escrow; borrower and buyer authorize open with GATED
    Open --> Open: Blend auction opens when unhealthy
    Open --> Settled: borrower repay
    Open --> Settled: borrower settle anytime
    Open --> Settled: anyone settles if auction live, matured, or debt-free
    Settled --> Settled: buyer claim, borrower withdraw_gated, anyone may sync_orphans
    note right of Open
        A partial liquidation fill leaves orphaned NOTE in the pool.
        sync_orphans pools it after the fill if the backing can move.
        repay and settle also attempt to pool it.
    end note
```

### Contracts and calls

```mermaid
flowchart LR
    buyer["Buyer (reserves USDC)"]
    borrower["Borrower (issuer-approved)"]
    escrow["Covered escrow (one per loan)"]
    cover["Cover (NOTE minter + shared redemption pool)"]
    pool["Blend v2 pool (unmodified)"]
    issuer["Issuer (GATED flags)"]

    buyer -->|"reserve USDC"| escrow
    borrower -->|"GATED"| escrow
    escrow -->|"mint_for: NOTE 1:1 against GATED"| cover
    cover -->|"NOTE"| escrow
    escrow -->|"supply NOTE as collateral, borrow USDC"| pool
    pool -->|"USDC loan"| borrower
    escrow -->|"sync_orphans / pool_orphans: min GATED held, orphans"| cover
    escrow -->|"claim: GATED excess + leftover USDC"| buyer
    cover -->|"fill_auction: fill, repay bid and withdraw lot"| pool
    issuer -.->|"set_authorized cover once"| cover
    issuer -.->|"set_authorized escrow per loan"| escrow
```

## Title mode

`title-escrow` is the spender on the underwriter's allowance and moves shares to the recipient fixed at construction. It never holds the asset. Its `probe` runs a self-transfer that always reverts with `ProbeOk` (9001) and rolls back. If `pull` failed and `probe` fails with an allowlisted Stellar Asset Contract error, the fault is on the underwriter's side; if `probe` reverts with `ProbeOk`, the underwriter's side is sound and the fault is on the borrower's side.

`title-desk` deploys every title-escrow itself (`open_escrow`) and records it. `open_escrow` rejects an asset whose executable is not a Stellar Asset Contract (`NotStellarAsset`, 9102) and rejects the current SAC admin and the original credit-asset issuer as underwriters (`IssuerUnderwriter`, 9103). The issuer check still applies after SAC admin handover. `deliver(escrow)` is admin-only, rejects escrows the desk did not open (`UnknownEscrow`, 9101), and calls `pull`; on success it returns `Delivered`. If `pull` fails with a contract error in the allowlist `{6, 9, 10, 11, 13}`, it calls `probe` in the same invocation: `ProbeOk` gives `BorrowerSide`, an allowlisted contract error gives `UnderwriterSide`, anything else gives `Inconclusive`. Any other pull failure is `Inconclusive`.

## Gates

The gates are the checks we set before building. Results are recorded in [GATES.md](GATES.md); raw testnet state and hashes are in `scripts/testnet/`.

| Gate | Check | Result | Evidence |
|---|---|---|---|
| (a) Official factory pool | Pool on Blend v2's official testnet factory with TGATE and USDC; holder posts 1,000 TGATE and borrows 100 USDC | Pass, testnet 2026-12-18 | [gate-a.md](testnet/gate-a.md), tx `896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405` |
| (b) Before: stock pool listing GATED | Unapproved stranger fills a liquidation, holds the GATED position and borrows 100 USDC against it, then cannot withdraw GATED | Pass, local | `before_unapproved_filler_wins_and_token_stays_in_pool` (`gates/src/gate_b.rs`), [GATES.md](GATES.md) |
| (c) Covered exit in one call | `settle` repays and withdraws with or without a live auction | Pass, local | `covered_exit_no_auction_is_one_call`, `covered_exit_with_open_auction_is_one_call` (`gates/src/gate_cd.rs`), [GATES.md](GATES.md) |
| (d) Revoked buyer | Buyer revocation does not block repayment; new auction and claim fail while revoked | Pass, local | `revoked_buyer_repay_succeeds_and_new_auction_fails` (`gates/src/gate_cd.rs`), [GATES.md](GATES.md) |
| (e) Restricted NOTE reserve | Blend lists NOTE; registered holder supplies, borrows, repays, withdraws; unregistered liquidation filler cannot withdraw NOTE | Pass, local | `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`), [GATES.md](GATES.md) |
| (f) Title-mode fault attribution | `deliver` returns Delivered, BorrowerSide, UnderwriterSide or Inconclusive; unregistered escrow rejected | Pass, local and testnet 2026-12-18/19 | [gate-f.md](testnet/gate-f.md), `title-desk` and `title-escrow` tests, txs below |

Gate (ctl) ran the issuer controller on testnet with a stand-in cover on a fresh `TCTL` asset ([testnet/gate-ctl.md](testnet/gate-ctl.md)). The addresses and every transaction of gates (a) and (f) are in [testnet/gate-a.md](testnet/gate-a.md), [testnet/gate-f.md](testnet/gate-f.md), `scripts/testnet/gate_a.txs` and `scripts/testnet/gate_f.txs`. Operator key names for these older runs keep their original `tidelock-` prefix; the live covered market uses `perihelion-fresh-`.

Redemption completion ran in the keeper's local long-redemption run ([keeper/test/local/long-redeem.result.md](../keeper/test/local/long-redeem.result.md)): local transaction `4deacd86a43ab4f26d2eee283e101148a7b5c4907dfaf883eba556afd11e369a` paid the holder 17.5 GATED at the pro-rata pool rate.

## Commands

Run from the repository root in WSL Ubuntu or Linux. CI uses Rust 1.99.1 with the `wasm32v1-none` target and `rustfmt`, and Stellar CLI 30.0.1. Install GNU Make, Git, a C compiler, Python 3 and standard GNU utilities (including `sha256sum` and `cmp`). The scripts use Bash and curl. For the web app, keeper and full clean-clone check, use Node.js 24 and npm 11 with the checked-in lockfiles. The local demos and browser end-to-end tests also need a running Docker daemon.

```bash
rustup toolchain install 1.99.1 --target wasm32v1-none --component rustfmt
rustup override set 1.99.1
stellar --version
```

The local and testnet demo scripts also need Python's `cryptography` package: `python3 -m pip install -r scripts/requirements.txt`, or `sudo apt install python3-cryptography`.

### Build and test

```bash
export CARGO_TARGET_DIR="$HOME/perihelion-target"
make fmt
make verify
make build
make test
make clean-clone
```

`make verify` checks the pinned Blend hashes, then rebuilds 23 contracts: covered-escrow, title-escrow, pool-governor, dealer-holder, cover, note, title-desk, issuer-controller, reserve-quote, guarded-feed, loan-escrow, sandbox-desk, sandbox-seat, sandbox-oracle, open-desk, drill-desk, drill-oracle, earn-oracle, earn-window, standby-escrow, standby-factory, standby-desk and working-escrow. It compares the builds byte for byte with every committed copy in `gates/testdata/`, `sandbox-gates/testdata/`, `contracts/title-desk/testdata/`, `contracts/dealer-exit/testdata/` and `scripts/standby/contracts/`, except `local_source.wasm`, a [test price source with its own build command](buyer-funded.md#check-the-test-price-source). Last, `scripts/verify-release.py` checks `deployments/release.json` and compares eight of the builds with the hashes in it; title-desk has no committed copy and is checked only there. `make verify` does not contact the network, so it does not show what is deployed. `make test` runs the gates with four test threads, then the tests of the demo contracts, then the rest of the workspace, and then the slow gate tests for buyer-funded loans. Run one Cargo test command at a time per target directory. `make clean-clone` clones the current committed branch into a temporary directory, runs Rust and npm checks, and checks the Make targets and script paths named in the README. To select a specific ref, run `make clean-clone REF=<commit>`.

There are 403 gate tests and 115 contract unit tests, counted from `#[test]` in the source. In a full run on 30 December 2026 on the branch `test/working-cash`, the 401 tests then in the suite all passed; two gate tests were added after that run. No test log is stored in the repository. 67 of the gate tests, in `gates/src/standby.rs`, are for the [buyer-funded loans](buyer-funded.md) and take 10 to 20 minutes; `make test-standby` runs only them and `make test-core` runs everything else. The [repository layout](#repository-layout) lists the gate tests by file. The contract unit tests are in `contracts/cover` (1), `contracts/pool-governor` (4), `contracts/note` (19), `contracts/title-desk` (28), `contracts/title-escrow` (21), `contracts/issuer-controller` (15), `contracts/cover-standin` (1), `contracts/dealer-exit` (3), `contracts/earn-oracle` (3), `contracts/earn-window` (5) and `contracts/working-escrow` (15). The NOTE, title and working-escrow property tests are in `props.rs` modules. The gate suite runs against Blend v2's unmodified wasm pinned in `blend-wasm/`; the hashes are in `blend-wasm/SHA256SUMS`. `web/` and `keeper/` each have a Vitest suite run with `npm test`; `keeper/` also has a separate local-network test with `npm run test:integration`.

The demo contracts have their own tests, counted separately and run against the same Blend files with `cargo test -p sandbox-gates`:

- 38 tests in `sandbox-gates/src/open.rs`: the [practice market](#the-practice-markets).
- 11 tests in `sandbox-gates/src/drill.rs`: the auction drill.
- 16 tests in `sandbox-gates/src/sandbox.rs`: the [judge sandbox](#the-judge-sandbox).

Among them: `two_people_meet`, `buyer_cancels_before_the_house_loan_opens`, `stranger_closes_a_due_loan`, `stranger_cannot_freeze`, `price_falls_for_one_loan_and_anyone_closes_it_during_the_auction` and `price_stops_blend_refuses_and_the_loan_still_closes`. They load the builds in `sandbox-gates/testdata/`, the files the scripts upload. `make verify` rebuilds all of them and compares them with these files.

After changing a contract whose wasm is loaded by another crate's tests, rebuild and refresh its fixture before testing.

```bash
stellar contract build --locked --package covered-escrow
cp "$CARGO_TARGET_DIR/wasm32v1-none/release/covered_escrow.wasm" gates/testdata/covered_escrow.wasm
stellar contract build --locked --package title-escrow
cp "$CARGO_TARGET_DIR/wasm32v1-none/release/title_escrow.wasm" contracts/title-desk/testdata/title_escrow.wasm
stellar contract build --locked --package dealer-holder
cp "$CARGO_TARGET_DIR/wasm32v1-none/release/dealer_holder.wasm" contracts/dealer-exit/testdata/dealer_holder.wasm
```

### Check the public records

```bash
cd keeper
npm run check:public
```

This needs only Node.js 24 and the internet. It installs the keeper's packages, builds it and runs `keeper/src/check-public.ts`, which reads the testnet records in `deployments/` and `scripts/testnet/` and checks them against Stellar with the same verifiers as `make verify-demo` and `make verify-keeper-loan`. It then compares the recorded amounts, parties, steps and times with what the transactions moved, for the loans with a paid buyer as well, and builds the site's loan evidence again from them. See [what each line means](../keeper/README.md#check-every-public-claim-npm-run-checkpublic).

### Local demo

```bash
make demo NETWORK=local
```

This runs `bash scripts/demo-local.sh` against an isolated protocol-30 Stellar quickstart container on port 8020. It records local state and receipts separately from testnet; local runs are local evidence, not testnet evidence. The scripts sign `escrow.open` with both the borrower and the buyer and set a 14-decimal price feed. See [the local demo runbook](local-demo.md).

### Testnet demo

```bash
make health NETWORK=testnet MARKET=fresh
make demo NETWORK=testnet MARKET=fresh
make repay-backstop NETWORK=testnet MARKET=fresh   # within 30 minutes: Loan B leaves a debt on Blend's backstop
make demo-request NETWORK=testnet MARKET=fresh RUN=<run>
make demo-complete NETWORK=testnet MARKET=fresh RUN=<run> REQUEST_TX=<hash>
make demo-issuer NETWORK=testnet MARKET=fresh
```

`make health NETWORK=testnet MARKET=fresh` runs the read-only `scripts/testnet/health.sh` check. Every demo target requires an explicit `NETWORK`. `make demo NETWORK=testnet MARKET=fresh` runs `scripts/demo.sh` using the saved market state and the `perihelion-fresh-*` Stellar CLI identities. Testnet commands need `MARKET=fresh`, which selects the [live covered market](testnet/covered-market.md): a pool with only USDC and NOTE and a 14-decimal price feed. They read its saved state from `scripts/testnet/fresh.env`; the demo commands also need our keys. The scripts refuse the older pool, which cannot host a covered loan with the frozen contracts. The recorded run is `20261224135523-81ecf1`. The commands run both loans, stop at a durable pause after the bidder withdraws NOTE, and write `deployments/runs-fresh/testnet-<run>/` (`run.json`, `journal.jsonl`, archived receipts) and the story hashes in `scripts/testnet/demo.fresh.txs`. `make demo-request NETWORK=testnet MARKET=fresh RUN=<run>` sends the redemption request for that run, and `make demo-complete NETWORK=testnet MARKET=fresh RUN=<run> REQUEST_TX=<hash>` completes it once the 17,280-ledger delay has passed. `make verify-demo NETWORK=testnet MARKET=fresh RUN=<run>` checks the recorded run read-only. `make demo-issuer NETWORK=testnet MARKET=fresh` runs the issuer-loans demo; `make repay-isolation` with its `RUN=<run>` then repays the third loan it leaves open. `make demo-keeper` opens a loan that the keeper closes, and `make verify-keeper-loan` checks it. `make demo-quote` runs the four paid loans; `make verify-quote` and `make export-quote` read a finished run and need `RUN=<run>`. See the [testnet runbook](testnet/runbook-dec26.md).

### Web app

With Node.js 24, `npm ci` and `npm run dev` in `web/` serve the site at `http://localhost:5173`, reading public testnet. To use a local market instead, deploy it from the repository root before you start the app, then open `http://localhost:5173/?network=local`.

```bash
bash scripts/local/deploy.sh
cd web
npm ci
npm test
npm run dev
```

For the browser tests, use a fresh local deployment and run from `web/`. Playwright starts its own Vite server on port 5177; set `E2E_PORT` to change it.

```bash
npx playwright install chromium
npm run e2e -- e2e/local.spec.ts
```

See [web/README.md](../web/README.md) for deployment files and the testnet preview.

### Practice markets

Run in WSL or Linux with Stellar CLI 30.0.1 and Node.js 24. `MARKET` is `open` for the app's market or `drill` for the auction drill.

```bash
MARKET=open NETWORK=local bash scripts/open/deploy.sh
MARKET=open NETWORK=local bash scripts/open/check.sh
bash scripts/open/test-deploy.sh
```

The first command starts its own local Stellar container on port 8071, deploys the market, runs trial loans and writes a local market file that git ignores. The second only reads. The third stops a deployment after every stage and resumes it, on a container of its own. With `NETWORK=testnet`, `deploy.sh` sends real testnet transactions, and the same command continues after a stop. Its state and keys stay outside the repository, in `~/perihelion-open-state` or `~/perihelion-drill-state`.

`node web/scripts/open-live.ts <market file>` runs the flows of the app's market from fresh accounts through the same client the page uses, and exits 1 if any fails.

`MARKET=earn` deploys a third market, which the app does not use. Its lenders lend, and its buyer locks, a test dollar that gains value while it waits. `earn-loans.sh` then runs two loans in it, one taken back and one repaid, and writes a record of both. It stops with exit 4 when the next step is far off, and the same command continues later:

```bash
MARKET=earn NETWORK=local bash scripts/open/deploy.sh
NETWORK=local bash scripts/open/earn-loans.sh
bash scripts/open/test-earn-loans.sh
```

The last command needs no network: it checks that a stopped run never opens a loan twice. This market's state is in `~/perihelion-earn-state`.

Visitors leave practice loans open past their due time. This lists the overdue loans of the open desk on testnet and simulates closing each one. It sends nothing, and needs `npm ci` in `web/` or `keeper/` first:

```bash
node scripts/open/close-due.mjs
```

With `--send` it closes them one at a time from its own throwaway account, prints each transaction hash and exits 1 if a loan could not be closed. It skips loans less than 60 minutes overdue (`--grace-minutes`) and the 2 most recently due ones (`--leave`), so visitors still find some to close. The locked cash pays the lenders. The tool never adds cash of its own: it reports a loan that would need some and leaves it open. Its key is in `~/.perihelion-close-due/key`, outside the repository.

### Judge sandbox

```bash
bash scripts/sandbox/test-scripts.sh
bash scripts/sandbox/test-lifetimes.sh
NETWORK=local bash scripts/sandbox/deploy.sh
NETWORK=local bash scripts/sandbox/check.sh
```

The first command sends no transaction; part of it reads public testnet. The second runs the lifetime stage and the lifetime check against a stand-in network on this computer. The third starts its own local Stellar container on port 8031, deploys the sandbox market and writes a local market file that git ignores. The fourth only reads that market. Two longer tests use containers of their own: `scripts/sandbox/test-deploy.sh` stops the deployment after every stage and resumes it, and `scripts/sandbox/test-recovery.sh` covers refused sends, lost replies, expired transactions and dropped connections. For the page's browser test, see [web/README.md](../web/README.md#sandbox-page-browser-test).

The deployment extends its contracts, their code and every lasting entry that its trial loans used to 180 days, reads each one back and only then marks that step done. If some are short, it names them, and the same command extends only those. `check.sh` fails when the shortest lifetime is below 150 days, so it passes for the first 30 days after the extension. Later, name a lower limit in whole days:

```bash
SBX_MIN_LIFETIME_DAYS=60 NETWORK=testnet bash scripts/sandbox/check.sh
```

To extend the lifetimes again after a finished deployment, run `deploy.sh` with `SBX_EXTEND_AGAIN=1`. That sends transactions from the deployer account, so it does not work once the accounts are locked. A deployment that an earlier version of the script finished was not read back, so a plain rerun stops and asks for the same setting.

### Keeper

After `bash scripts/local/deploy.sh` has written `deployments/local.json`, run from the repository root. The local deploy seeds and funds the identity used in this example. Run one pass with `npm run once` or run continuously with `npm run watch`.

```bash
cd keeper
npm ci
npm test
KEEPER_IDENTITY=perihelion-local-stranger npm run once
KEEPER_IDENTITY=perihelion-local-stranger npm run watch
```

The keeper simulates `sync_orphans` before signing. It logs and skips `SyncBlocked` (#9), retries on later cycles if orphans remain, and can sync zero-backed orphans because they need no GATED transfer. It only looks at covered loans, so it does not prevent a [planned default in the shared pool](../SECURITY.md#operational-and-issuer-limits). See [keeper/README.md](../keeper/README.md) for configuration and integration tests.

`npm run reconcile` in `keeper/` produces a read-only issuer and transfer-agent reconciliation report from on-chain contract state and events as `reconciliation.json` and `reconciliation.md` (see [keeper/README.md](../keeper/README.md#reconciliation-report)).

### Recorded testnet gates

These commands belong to the older pool and title mode, not to the live covered market. The gate scripts use Stellar CLI 30.0.1 and the local `tidelock-*` identities. They are idempotent by stage and write state and transaction hashes in `scripts/testnet/`. The live covered market was set up with `NETWORK=testnet MARKET=fresh bash scripts/testnet/gate_a.sh all` and the `perihelion-fresh-*` identities.

```bash
NETWORK=testnet bash scripts/testnet/gate_a.sh
NETWORK=testnet bash scripts/testnet/gate_f.sh
```

## Repository layout

```text
.
├── README.md                       the product, the proof and how to check it
├── SECURITY.md                     who can do what, invariants, attack tests, known limits, findings, reviews
├── AGENTS.md                       build, test and evidence rules for AI agents
├── LICENSE                         Apache License 2.0, for Perihelion's own code
├── THIRD_PARTY_NOTICES.md          third-party notices (wasm, fonts, dependencies)
├── Cargo.toml, Cargo.lock          Rust workspace: soroban-sdk 30.0.0
├── blend-wasm/                     pinned Blend v2 and CometDEX v1.0.0 wasm (pool, factory, backstop, comet, emitter, oracle mock)
│   ├── SHA256SUMS                  pinned hashes; do not edit
│   └── LICENSE-BLEND               Blend's MIT license (five Blend artifacts; comet.wasm is AGPL-3.0)
├── contracts/
│   ├── cover/                      per-market NOTE minter, loan factory, shared redemption pool
│   ├── covered-escrow/             per-loan escrow over NOTE (the covered loan)
│   ├── note/                       restricted NOTE receipt token (SEP-41 operations; event stream incomplete)
│   ├── pool-governor/              Blend pool admin wrapper
│   ├── loan-escrow/                direct-collateral escrow for gates (c) and (d)
│   ├── issuer-controller/          optional one-time GATED SAC admin controller
│   ├── reserve-quote/              experimental compensated reserve quote
│   ├── dealer-exit/                experimental local-only dealer cash exit
│   ├── dealer-holder/              minimal per-quote holder deployed by dealer-exit
│   ├── valuation-guard/            experimental local-only advisory admission wrapper
│   ├── guarded-feed/               price feed, one public testnet run
│   ├── standby-desk/, standby-escrow/, standby-factory/  buyer-funded loans, one public testnet run
│   ├── cover-standin/              test-only stand-in cover for gate (ctl)
│   ├── open-desk/                  demo only: test money, asks, issuer orders and the missing side in the app
│   ├── drill-desk/                 demo only: lowers or stops one loan's price in the auction drill
│   ├── drill-oracle/               demo only: the auction drill's price feed
│   ├── earn-oracle/                demo only: price feed for a test dollar that rises 4% a year
│   ├── earn-window/                demo only: exchanges that test dollar for plain test dollars
│   ├── working-escrow/             optional practice market: an escrow whose locked cash is deposited in the pool
│   ├── sandbox-desk/               demo only: plays issuer, buyer and lender in the judge sandbox
│   ├── sandbox-seat/               demo only: one reserve buyer per sandbox visitor
│   ├── sandbox-oracle/             demo only: fixed price of 1.00 for the sandbox
│   ├── title-desk/                 title-mode desk and deliver verdicts
│   └── title-escrow/               title-mode spender escrow
├── docs/
│   ├── GATES.md                    recorded gate results
│   ├── GATES-notes.md              corrections to line numbers in recorded files
│   ├── reference.md                this file
│   ├── ECONOMICS.md                buyer economics, worked examples, measured local experiments
│   ├── market.md                   market fit, counter-evidence, first users
│   ├── market-evidence.json        dated collateral appendix (flags, reserve visibility, missing coverage)
│   ├── pilot.md                    first-customer story, reserve-provider decision sheet, issuer assessments
│   ├── integration.md              restricted-collateral integration guide and version compatibility
│   ├── reference-architecture.md   reusable restricted-collateral arrangement and direct-collateral controls
│   ├── conformance.md              proposed restricted-collateral conformance suite (no SEP status)
│   ├── issuer-integration.md       issuer controller lifecycle, integration checklist and assessments
│   ├── buyer-funded.md             optional buyer-funded loans: how they work, risks, limits
│   ├── judges.md                   one-screen guide for a judge
│   ├── submission.md               submission text
│   ├── loan-evidence.md            format of the site's loan evidence file
│   ├── yield-cash.md               locked cash that earns while it waits: two testnet loans, local test, limits
│   ├── price-feed.md               the guarded price feed, one public testnet run
│   ├── price-panel-format.md       format of the price panel's data
│   ├── quote-loans-format.md       format of the paid loans' data
│   ├── local-demo.md               local demo runbook
│   └── testnet/
│       ├── covered-market.md       the live covered market: addresses, hashes, setup transactions
│       ├── gate-a.md               gate (a) testnet run
│       ├── gate-f.md               gate (f) testnet run
│       ├── gate-ctl.md             issuer-controller testnet run with cover-standin
│       └── runbook-dec26.md        the older pool (history), and what loans on the live market need
├── gates/                          integration tests against Blend's pinned wasm
│   ├── src/attacks.rs              53 attack and regression tests
│   ├── src/audit.rs                10 matched comparison tests
│   ├── src/controller.rs           4 issuer-controller tests with the real cover
│   ├── src/covered.rs              59 covered-loan happy-path and regression tests
│   ├── src/dealer.rs               29 dealer-exit tests
│   ├── src/feed.rs                 27 guarded price feed tests
│   ├── src/gate_b.rs (1), gate_cd.rs (9), gate_e.rs (1)
│   ├── src/governor_attacks.rs     25 governor policy attack tests
│   ├── src/invariants.rs           8 covered-loan invariant tests (4 property-based, 4 deterministic)
│   ├── src/pool_default.rs         12 planned-default and USDC collateral factor tests
│   ├── src/pool_status.rs          20 on-ice/frozen and auction boundary tests
│   ├── src/quotes.rs               17 reserve-quote tests
│   ├── src/standby.rs              67 buyer-funded loan tests (slow)
│   ├── src/valuation.rs            32 valuation-guard tests
│   ├── src/working.rs              23 tests of locked cash deposited in the pool (2 property-based)
│   ├── src/yield_cash.rs           6 tests of locked cash that is a vault share
│   ├── src/lib.rs, fixture.rs, blend.rs
│   └── testdata/covered_escrow.wasm, working_escrow.wasm  built escrow wasm loaded by fixture.rs
├── sandbox-gates/                  tests of the demo contracts, with the builds the scripts deploy
├── scripts/open/                   deploys and checks the app's two practice markets
├── scripts/sandbox/                deploys and checks the judge sandbox market
├── scripts/standby/                sets up, runs, watches and verifies buyer-funded loans
├── deployments/                    addresses, release hashes and run records
├── deployments/runs-standby/       the records of the local and the public buyer-funded run
├── web/                            the site: the app, issuer page, loan evidence and console
├── keeper/                         TypeScript keeper with local integration and long-redemption scripts
└── scripts/testnet/                gate_a.sh, gate_f.sh, gate_ctl.sh with saved env and txs
```

## What is mocked

- **The issuer.** GATED, TGATE and TPROBE are Stellar test assets whose issuer flags (auth required, revocable, clawback) we set and whose issuer keys we hold (`GDQQYR2...` for the older pool's TGATE, `GC4GH7O...` for TPROBE; the live covered market's TGATE has its own issuer). Authorization, minting and clawback are controlled by us, not by a real fund administrator.
- **The price oracle.** Tests use Blend's mock oracle (`blend-wasm/oracle_mock.wasm`, hash `66c0b87b...`). Tests set the price to values including 1.00, 0.99, 0.90 and 0.85. On testnet our oracle contracts run the same mock wasm: `CDXAJLAR...` for the older pool and `CBMMXIDY...` for the [covered market](testnet/covered-market.md). Our scripts set the prices on both with the mock's `set_price_stable`. The practice markets use the demo feeds [above](#the-practice-markets). The mock reports such a price with the current time, so it never reaches Blend's 24-hour age limit.
- **Liquidity providers and bidders.** The USDC lender, backstop depositor and liquidation fillers are test accounts we create and fund with minted test tokens: `whale` in the local fixture (100,000 USDC supplied to the pool, 50,000 LP shares deposited to the backstop), `tidelock-whale` on the older testnet pool and `perihelion-fresh-whale` on the covered market. Buyers, borrowers, liquidators and outsiders in the tests are generated or throwaway keypairs we control.
- **Auth in local tests.** Local tests use the Soroban test environment. Most `settle`, `repay`, `request_redeem` and `pool_orphans` tests check auth by mocking only the caller's own signature for that call; setup and many other calls use `mock_all_auths()`. `complete_redeem` is permissionless and tested with no auth entries. The escrow authorizes the pool's token pulls itself with `authorize_as_current_contract`. Blend itself is not mocked: the tests load Blend v2's unmodified wasm pinned in `blend-wasm/` (hashes in `blend-wasm/SHA256SUMS`).
- **Testnet assets and accounts.** All assets are testnet tokens with no value. On the older pool, Blend's test issuer provides USDC and BLND and the backstop was funded through Blend's faucet, as described in [SECURITY.md](../SECURITY.md#known-limits). On the covered market we issue the test shares, USDC and BLND ourselves. Gate (f) uses throwaway classic accounts (`tidelock-u1`, `tidelock-u2`, `tidelock-u3`, `tidelock-u5`, `tidelock-bok`, `tidelock-blim`, `tidelock-bnone`) and adds a flat 4,096 write bytes and 1,000,000 stroops of resource fee to every `deliver` transaction because simulation under-counts write bytes for failed deliveries (`docs/testnet/gate-f.md`, finding 1).
- **Issuer integration and artifacts.** We demonstrate an issuer-controlled test asset and publish [integration assessments](pilot.md) for WisdomTree and Spiko; no regulated issuer integration, approval or partnership exists. Which build runs where is listed in [integration.md](integration.md#3-version-and-artifact-compatibility).
