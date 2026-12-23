# Perihelion

**Evaluating the project?** Start with [docs/judges.md](docs/judges.md), the two-minute check for a judge: what to open, which commands to run, and what each proves, with local evidence separated from public testnet evidence.

## What it is

**Other Blend projects we found, such as Overdose and Ballast, rely on an approved buyer stepping in after a loan goes bad. Perihelion locks the buyer's cash before the loan starts.**

Perihelion is a covered-loan market for permissioned or regulated tokenized assets on Blend v2. The gated shares stay in a per-loan escrow and never enter the pool. A reserve buyer commits USDC to that escrow before the loan opens; if the issuer freezes or takes the shares back, or the borrower defaults, that cash can repay the Blend loan.

The covered market is not on testnet yet. Local gate tests against Blend v2's pinned wasm are the covered-loan evidence, and the public testnet lifecycle is pending. [docs/submission.md](docs/submission.md) has the short version and [docs/judges.md](docs/judges.md) has the two-minute check.

GATED is a Stellar asset whose issuer has auth required, revocable and clawback set, the flags WTGX and BENJI use on Stellar. For each loan, the reserve buyer reserves USDC in a per-loan escrow and the borrower pledges GATED into it. A cover contract mints NOTE 1:1 against the GATED; the escrow posts NOTE as Blend collateral and borrows USDC to the borrower; the buyer's reserved USDC stays in the escrow to settle the loan or take the GATED. The buyer's reserve commits cash toward conditional settlement and recovery; it is not a guaranteed exit price or return.

## Who it is for

- **Tokenized fund issuers** who need borrowers to pledge fund shares as collateral without those shares leaving the issuer's authorization and clawback perimeter.
- **Holders of gated assets** who want USDC liquidity against their shares while keeping the issuer's controls on who may receive them.
- **Reserve buyers** who lock USDC for a specific loan and take the gated collateral on settlement if the borrower does not repay.
- **Counterparties in a title transfer** who need a neutral, on-chain verdict on which side failed to deliver shares (title mode).

## Market

Stellar carries about $4.9 billion of distributed RWA value with about 24,300 holders (rwa.xyz, 21 December 2026) against Blend v2's about $90.0 million TVL and $12.0 million borrowed (DefiLlama, 21 December 2026), and RedStone put RWA-accepting Blend pools just above $2M in August 2026. RedStone's 16 October 2026 research reports $3.56B of distributed RWA, $4.2M posted as lending collateral and 0.118% utilization, and notes that Templar's co-founder identified approved liquidation participants and dependable redemption as obstacles to lending against restricted fund tokens. Market fit, competitors, counter-evidence and first users are in [docs/market.md](docs/market.md); the dated collateral appendix is [docs/market-evidence.json](docs/market-evidence.json); the first-customer story, reserve-provider decision sheet and WisdomTree and Spiko integration assessments are in [docs/pilot.md](docs/pilot.md).

## The problem

On a stock Blend v2 pool that lists GATED directly, the issuer cannot stop an unapproved party from taking over the collateral through liquidation. In the test `before_unapproved_filler_wins_and_token_stays_in_pool` (`gates/src/gate_b.rs`), an approved holder supplies 1,000 GATED and borrows 850 USDC. The price is marked down to 0.90 and a liquidation auction opens. A stranger with no GATED authorization fills the auction, holds the GATED position, and borrows 100 USDC against it. The issuer's authorization stops the stranger from withdrawing GATED, and the pool's GATED balance is unchanged, but the collateral position now belongs to the stranger.

The fix is a restricted receipt token as the Blend reserve. Gate (e), `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`), shows Blend accepting NOTE as a reserve: the unregistered stranger who fills a liquidation still gets the NOTE position, withdrawal fails, and the pool's NOTE balance is unchanged (gate E does not assert the specific error). The `NoteError::NotAllowed` withdrawal error is asserted in `unauthorized_outsider_cannot_register_or_withdraw_note` (`gates/src/attacks.rs:1346-1410`).

## How it works

### Contracts

| Contract | Path | Role |
|---|---|---|
| Cover | `contracts/cover` | One per market `(pool, GATED, NOTE, USDC)`. NOTE minter. Deploys per-loan escrows, registers them as NOTE holders, mints and burns NOTE, and holds the shared redemption pool. |
| NOTE | `contracts/note` | Restricted token implementing SEP-41 token operations. Transfers only move between the pool and a registered holder. Mint and the direct `burn` entry point require the cover's auth. Its constructor needs no minter auth, so it can deploy before the cover. Its standard token event stream is not yet complete (see known limits). |
| Covered escrow | `contracts/covered-escrow` | One per loan. Holds the buyer's USDC reserve and the borrower's GATED. Owns the Blend position. Exits with `repay`, `settle`, `claim`, `cancel`, `withdraw_gated` and `sync_orphans`. |
| Pool governor | `contracts/pool-governor` | The Blend pool admin for the market. Exposes a small set of bounded admin actions and has no `propose_admin`, so it can never hand the role away. |
| Issuer controller | `contracts/issuer-controller` | Optional one-time handover of the GATED SAC admin role from the issuer to a controller contract: the owner approves or revokes a cover, anyone can authorize an escrow registered by the cover (`cover.is_escrow`), and the owner can call `set_authorized`, `mint`, `clawback` and `set_admin`. `authorize_escrow` works once per escrow; after the owner freezes or authorizes an escrow, only the owner can change it (`ControllerError::IssuerDecides`, 3). Freezes made before the controller took over are not remembered, so repeat each freeze through `set_authorized` before approving the cover. The controller is exercised by `gate_ctl.sh` using a stand-in cover. The new-market setup in `gate_a.sh` (`MARKET=fresh`, and every local run) makes the controller the shares' admin; the older pool's setup used direct issuer authorization. |
| Title desk | `contracts/title-desk` | Deploys title-mode escrows and runs `deliver`: pull, then probe on failure, in one call. |
| Title escrow | `contracts/title-escrow` | One per title-mode loan. Never holds the shares; is the spender on the underwriter's allowance and moves them to a fixed recipient. |
| Loan escrow | `contracts/loan-escrow` | Direct-collateral escrow for gates (c) and (d), with raw GATED in the pool. The buyer can `cancel` while the loan is `Funded`, recovering the reserve and closing the escrow to future opens. After settlement, `claim` can pay unused cash even when no collateral survives. |

**Experimental reserve quote (local-only).** `contracts/reserve-quote` adds a prefunded, fixed-term compensated quote that the provider can cancel until drawn: the provider commits its reserve to one quote, the borrower draws it in a single atomic call that opens the covered loan, and the borrower pays a stated premium (17 USDC on the measured 850 USDC loan against a 1,000 USDC reserve: 2.00% of the loan, 1.70% gross return on committed reserve for the tested immediate-repayment outcome, not an annual or 30-day yield) only if the draw succeeds, while the whole reserve stays in the loan's escrow. It is an **experimental local-only contract**, tested by **LOCAL gate tests with mocked authorization trees** (`gates/src/quotes.rs`, 17 tests); **it is not part of any testnet deployment** and has no testnet or mainnet deployment. See [docs/pilot.md](docs/pilot.md#2-reserve-provider-decision-sheet) and [docs/ECONOMICS.md](docs/ECONOMICS.md#experimental-quoted-reserve).

**Experimental dealer cash exit (local-only).** `contracts/dealer-exit` and `contracts/dealer-holder` let an issuer-approved dealer buy a liquidation bidder's Blend position for USDC without the bidder ever holding NOTE or GATED. Each quote deploys its own minimal holder contract through the deterministic deployer pattern used by `title-desk`, permanently bound to DealerExit, the dealer, the Cover and the quote id, so every quote has a per-quote holder (not a shared holder) for attribution and parallel redemptions. It is a **local-only experiment**: not deployed to testnet or mainnet, no keeper or web integration, and not part of any testnet deployment. Tests are in `gates/src/dealer.rs` (29 gate tests, including `happy_path_quote_repays_debt_delivers_note_and_pays_bidder`, `composition_bidder_position_unwinds_to_registered_dealer_under_real_auth`, `two_executed_quotes_support_parallel_same_dealer_redemptions`, `equal_value_cover_request_cannot_cancel_or_complete_quote` and `capped_claim_then_returned_gated_is_swept_to_dealer_once`) plus 3 unit tests in `contracts/dealer-exit`. The holder fixture is `contracts/dealer-exit/testdata/dealer_holder.wasm`; `make verify` rebuilds it and compares it byte for byte. See [docs/ECONOMICS.md](docs/ECONOMICS.md#9-dealer-cash-exit-experimental-priority-44).

**Advisory valuation admission guard (local-only, advisory only).** `contracts/valuation-guard` is an optional wrapper that evaluates synthetic, caller-supplied NAV, price observations, market status and dealer capacity before composing into `cover.open_loan`. It is **ADVISORY only and bypassable**: a borrower and buyer can call the frozen `cover.open_loan` directly with their own authorization and skip the guard, and the guard has no recheck when a funded escrow later draws (`direct_cover_admits_while_guard_rejects_impaired_backing`, `draw_is_not_rechecked_after_guard_rejects_closed_market_admission` in `gates/src/valuation.rs`). It does not replace Blend's oracle, which is fixed at pool creation, and it does not change repayment, settlement, claim or redemption paths. It is a **local-only experiment** with no testnet or mainnet deployment, no keeper or web integration and no claim of enforcement; the enforced V2 design is unimplemented. It is tested by 32 LOCAL gate tests in `gates/src/valuation.rs` (including `guard_admits_healthy_synthetic_inputs_and_composes_open_loan`, `guard_rejects_divergent_quote`, `guard_requires_buyer_and_borrower_authorization`, `guard_rejects_impaired_backing_from_cover`, `repay_completes_after_guard_rejects_closed_market_admission` and `cancel_redeem_returns_note_while_guard_rejects_closed_market_admission`). See [docs/market.md](docs/market.md) for the full limits and the unimplemented V2 design.

### The covered loan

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

### Title mode

`title-escrow` is the spender on the underwriter's allowance and moves shares to the recipient fixed at construction. It never holds the asset. Its `probe` runs a self-transfer that always reverts with `ProbeOk` (9001) and rolls back. If `pull` failed and `probe` fails with an allowlisted Stellar Asset Contract error, the fault is on the underwriter's side; if `probe` reverts with `ProbeOk`, the underwriter's side is sound and the fault is on the borrower's side.

`title-desk` deploys every title-escrow itself (`open_escrow`) and records it. `open_escrow` rejects an asset whose executable is not a Stellar Asset Contract (`NotStellarAsset`, 9102) and rejects the current SAC admin and the original credit-asset issuer as underwriters (`IssuerUnderwriter`, 9103). The issuer check still applies after SAC admin handover. `deliver(escrow)` is admin-only, rejects escrows the desk did not open (`UnknownEscrow`, 9101), and calls `pull`; on success it returns `Delivered`. If `pull` fails with a contract error in the allowlist `{6, 9, 10, 11, 13}`, it calls `probe` in the same invocation: `ProbeOk` gives `BorrowerSide`, an allowlisted contract error gives `UnderwriterSide`, anything else gives `Inconclusive`. Any other pull failure is `Inconclusive`.

## Gates and evidence

Gate results are recorded in [docs/GATES.md](docs/GATES.md). Testnet runs are in [docs/testnet/gate-a.md](docs/testnet/gate-a.md) and [docs/testnet/gate-f.md](docs/testnet/gate-f.md); raw state and hashes are in `scripts/testnet/`.

| Gate | Check | Result | Evidence |
|---|---|---|---|
| (a) Official factory pool | Pool on Blend v2's official testnet factory with TGATE and USDC; holder posts 1,000 TGATE and borrows 100 USDC | Pass, testnet 2026-12-18 | [gate-a.md](docs/testnet/gate-a.md), tx `896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405` |
| (b) Before: stock pool listing GATED | Unapproved stranger fills a liquidation, holds the GATED position and borrows 100 USDC against it, then cannot withdraw GATED | Pass, local | `before_unapproved_filler_wins_and_token_stays_in_pool` (`gates/src/gate_b.rs`), [GATES.md](docs/GATES.md) |
| (c) Covered exit in one call | `settle` repays and withdraws with or without a live auction | Pass, local | `covered_exit_no_auction_is_one_call`, `covered_exit_with_open_auction_is_one_call` (`gates/src/gate_cd.rs`), [GATES.md](docs/GATES.md) |
| (d) Revoked buyer | Buyer revocation does not block repayment; new auction and claim fail while revoked | Pass, local | `revoked_buyer_repay_succeeds_and_new_auction_fails` (`gates/src/gate_cd.rs`), [GATES.md](docs/GATES.md) |
| (e) Restricted NOTE reserve | Blend lists NOTE; registered holder supplies, borrows, repays, withdraws; unregistered liquidation filler cannot withdraw NOTE | Pass, local | `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`), [GATES.md](docs/GATES.md) |
| (f) Title-mode fault attribution | `deliver` returns Delivered, BorrowerSide, UnderwriterSide or Inconclusive; unregistered escrow rejected | Pass, local and testnet 2026-12-18/19 | [gate-f.md](docs/testnet/gate-f.md), `title-desk` and `title-escrow` tests, txs below |

The covered market is not live on testnet yet. In this checkout the NOTE contract is deployed on testnet at `CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD` (tx `4af80239b0d1a2ffe4f158061f9d1ea8c601303a79ad8d09183a974e20edab4b`, wasm `7ced86fcf8dbbd1140d4e4a99d63266ab738addeac058582571ce4cdd3d5a26d`, built before the NOTE validation changes in commit `66f94c5`, merged in `35107d3`), the NOTE reserve is queued 2026-12-19 to unlock `2026-12-26T13:47:55Z`, and the cover, covered escrow and governor are not deployed yet (see known limits). That 26 December pool's price feed has 7 decimals and it lists the raw shares, so with the frozen contracts it cannot run a covered loan; covered loans will run on a new pool with a price feed of at least 14 decimals. `cover.open_loan` deploys each covered escrow from the buyer's own loan counter hashed with the buyer address, while `cover.loan_at(index)` lists every loan in opening order. The recorded testnet gate (a) run in this checkout lists TGATE directly on the pool and does not deploy the covered market. Gate (ctl) in this checkout records the issuer controller on testnet with a stand-in cover on a fresh `TCTL` asset ([docs/testnet/gate-ctl.md](docs/testnet/gate-ctl.md)). The covered flow is tested by the local gate tests against Blend's pinned wasm; a local rehearsal on an earlier contract build, before the buyer signature on `open` and the 14-decimal oracle rule, went through the durable pause, redemption request and completion (with `make demo-request` / `make demo-complete`) and title delivery, but its run directory was not kept (`docs/local-demo.md`; `docs/testnet/runbook-dec26.md#local-demo-rehearsal`). Redemption completion was also demonstrated earlier in the keeper's local long-redemption run (`keeper/test/local/long-redeem.result.md:23-32`). Behavior-to-test mapping and version differences are in [docs/integration.md](docs/integration.md); the pilot brief and issuer assessments are in [docs/pilot.md](docs/pilot.md).

### Measured local experiments (Priority 4)

These are **LOCAL gate-test results** against Blend v2's pinned wasm and the repository contracts (tests in `gates/src/audit.rs` and `gates/src/pool_status.rs`); no testnet or mainnet transactions were sent.

- **Matched issuer freeze (Experiment A).** `experiment_a_normal_settlement_matched_direct_and_covered`, `experiment_a_frozen_escrow_settlement_and_recovery` (`gates/src/audit.rs`). Matched terms: 1,000 GATED collateral, 850 USDC borrow, 1,000 USDC reserve, mock oracle 0.90, auction age 300 ledgers, no prior fill; debt at settlement attempt was 850.0004272 USDC in both markets. With normal authorization a third-party settle succeeds in both markets, remaining escrow debt is 0, the buyer recovers 149.9995728 USDC and 1,000 GATED, and Blend ends with 0 raw GATED (it held 1,000 raw GATED while the direct loan was open and 1,000 NOTE for the covered loan). With the escrow deauthorized on GATED, a third party cannot settle the directly collateralized loan: the loan stays `Open` with 850.0004272 USDC debt and 1,000 raw GATED in Blend, and the buyer recovers 0 before recovery. In the same frozen-issuer setup the covered loan settles to zero debt: Blend holds 0 raw GATED, the issuer's revocation keeps all 1,000 GATED shares reserved in the escrow, and the buyer recovers 149.9995728 USDC while holding 0 GATED. After escrow authorization is restored, the direct loan's third-party settle and buyer claim succeed and the covered buyer's claim succeeds; final buyer cash and GATED are 149.9995728 USDC and 1,000 GATED in both markets, and both escrow balances are 0.
- **Liquidation timing controls (Experiment B).** `experiment_b_liquidation_timing_controls`, `experiment_b_insufficient_funding_and_zero_contribution`, `experiment_b_inactive_pool_waiting_periods` (`gates/src/audit.rs`). Matched covered loans: 1,000 NOTE collateral, 850 USDC borrow, 1,000 USDC reserve, mock oracle 0.90; auction age is contract elapsed ledgers. (1) Prompt settle at age 0 with no fill: escrow debt 850.0000015 USDC, buyer spends 850.0000015 USDC and gets 149.9999985 USDC and 1,000 GATED back, caller contributes 0, bidder debt N/A (no bidder), backstop liability change 0. (2) Delayed settle at age 300 with no fill: escrow debt 850.0004272 USDC, buyer spends 850.0004272 USDC and gets 149.9995728 USDC and 1,000 GATED back, caller contributes 0, bidder debt N/A (no bidder), backstop liability change 0. (3) Delayed settle at age 300 after a 99% outside fill: escrow debt 429.2502158 USDC, buyer spends 4.2500022 USDC and gets 995.7499978 USDC and 10 GATED back, caller contributes 0, the bidder owed 420.7502115 USDC after settlement, repaid it in full, then redeemed 990 GATED, and the backstop liability changes by +4,250,000,000 dTokens (debt accounting units). Buyer and bidder GATED sum to the original 1,000. Funding controls on a full-reserve loan (850 USDC borrow and reserve against 1,000 GATED, age 300): debt 850.0004272 USDC, reserve 850.0000000, shortfall 0.0004272 USDC (4,272 stroops). Zero caller contribution and `max_topup = shortfall - 1` (4,271 stroops) fail `TopupTooLow`, leave the loan `Open`, and keep the 850 USDC in escrow; `max_topup = shortfall` succeeds, a stranger contributes 0.0004272 USDC, the buyer spends 850.0000000 USDC and receives 1,000 GATED, and the buyer gets 0 cash back. On an on-ice (status 3) or frozen (status 5) pool, settle at age 300 fails `AuctionDecaying` and leaves the loan `Open` with 0 backstop debt; at age 500 it succeeds, the buyer spends 850.0007111 USDC and receives 1,000 GATED, and the backstop liability change is 0.
- **Issuer never authorizes the pool for GATED (Experiment C).** `experiment_c_pool_never_authorized_for_gated` (`gates/src/audit.rs`). Two-reserve local deployment (USDC and NOTE): at every checked stage — after the covered loan opens, after the 100% liquidation fill, after borrower settlement, after bidder authorization, cover registration, debt repayment, NOTE withdrawal and redemption request, and after redemption completion — `gated.admin.authorized(pool)` is false and the pool holds 0 raw GATED. GATED moves borrower -> escrow (1,000 GATED), escrow -> cover at settlement (1,000 GATED), and cover -> bidder at completion (1,000 GATED); Blend collateral is 1,000 NOTE. The official testnet pool's per-transaction TGATE deltas were not measured.
- **Auction-position comparison (Experiment D).** `experiment_d_matched_auction_positions_and_approval_paths` (`gates/src/audit.rs`), `stranger_settles_intact_direct_escrow_at_exact_maturity_and_buyer_claims_both` (`gates/src/gate_cd.rs`). Matched full fills at oracle 0.90, auction age 300 ledgers, 1,000 collateral, 850 USDC borrow and 1,000 USDC reserve, each filled by a fresh unapproved bidder. Each bidder acquires a 1,000-token position (1,000 GATED / 10,000,000,000 bTokens direct; 1,000 NOTE / 10,000,000,000 bTokens covered) and assumes 425.0002136 USDC debt. Both can borrow another 100 USDC against the position. After both bidders repay their entire debt, including the additional 100 USDC borrow, withdrawing the restricted token before approval is rejected in both cases; covered registration before issuer approval fails `CoverError::NotAuthorized`. Direct delivery needs only the issuer's GATED authorization of the bidder; covered delivery needs issuer GATED authorization plus cover `register_redeemer` (NOTE registration), and issuer authorization alone still fails `NoteError::NotAllowed` on NOTE withdrawal. Before delivery, Blend holds 1,000 raw GATED in the direct case; in the covered case the cover holds 1,000 GATED and Blend holds 0 raw GATED. The direct bidder receives 1,000 GATED immediately after withdrawal; the covered bidder receives 1,000 GATED after NOTE withdrawal, `request_redeem`, the 17,280-ledger delay and `complete_redeem`. Final bidder GATED is 1,000 in both. For the direct loan with intact collateral and a stranger caller, settlement at `maturity - 1` second fails `NotSettleable`; at exact `maturity` it settles, the buyer receives the remaining escrow USDC and all 1,000 GATED, both escrow balances are 0, and a repeated claim fails `NothingToClaim`.
- **Mixed-fill regression.** `funded_mixed_fill_settles_and_reconciles_cash` (`gates/src/pool_status.rs`) adds the funded ordinary settlement after mixed early/late fills alongside the existing zero-top-up failure (`early_then_late_partial_fills_do_not_settle_over_live_debt`). It asserts that zero and `shortfall - 1` caller top-ups fail `TopupTooLow` with no state change; exact caller funding succeeds; the buyer pays `buyer_cap` and receives the kept GATED; USDC is conserved across buyer, caller, borrower, escrow, Blend pool, cover and liquidator (net 0); GATED is conserved at 1,000 across buyer, cover and escrow; the pool receives the full debt and backstop debt stays 0.

## Testnet evidence

Testnet operator key names retain their original `tidelock-` prefix.

All ids and hashes below are copied from `docs/testnet/gate-a.md`, `docs/testnet/gate-f.md`, `scripts/testnet/gate_a.txs` and `scripts/testnet/gate_f.txs`. The full transaction lists are in the `.txs` files.

### Contract ids (gate a)

| What | ID |
|---|---|
| Pool factory v2 (Blend official) | `CDV6RX4CGPCOKGTBFS52V3LMWQGZN3LCQTXF5RVPOOCG4XVMHXQ4NTF6` |
| Backstop v2 (Blend official) | `CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA` |
| Comet BLND:USDC LP (Blend official) | `CA5UTUUPHYL5K22UBRUVC37EARZUGYOSGK3IKIXG2JLCC5ZZLI4BDWDM` |
| BLND | `CB22KRA3YZVCNCQI64JQ5WE7UY2VAV7WFLK6A2JN3HEX56T2EDAFO7QF` |
| USDC (Blend test issuer) | `CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU` |
| Pool "TidelockGateA" | `CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2` |
| Oracle (`oracle_mock.wasm`, hash `66c0b87b...`) | `CDXAJLARN654GDOULJBIDXNSCPJRCWW2JNMKUA6R5WQUSMI74O2ID22B` |
| TGATE SAC (the GATED test asset) | `CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB` |
| TGATE issuer (auth required, revocable, clawback) | `GDQQYR2ESI3I3Q2RNEGXLWVTBZDKTM3T675ENNYFYSEDAOSIFJEJWER6` |
| Pool admin and oracle admin (`tidelock-admin`) | `GCD27DD7TVOCMRUOKJMEXXL26YI2CTW2TVV2MMYGUSF2TFOB6G2FDMIA` |
| Backstop depositor and USDC lender (`tidelock-whale`) | `GAKV4AOPD3YKIHGYW2BCMBNCRWH4HEOM3JNTCDDO2WXRY5B2KIG2H7EH` |
| Authorized TGATE holder and borrower (`tidelock-holder`) | `GCJNU3U2OEHBHFE3NOEYWNOLQGVFD3A32KJ3XVMZSDISULND6WYR5M4F` |

### Contract ids (gate f)

| What | ID |
|---|---|
| TPROBE issuer (`tidelock-pissuer`, auth required, revocable, clawback) | `GC4GH7OFK6YHRVY7CVE74QPGIKPDP7JB6P22H5OFZZAOUQ77I6CGNPJ6` |
| TPROBE SAC | `CD2QASF7HE76GV55SNYS2VJH5S4HKXT2SGGERAJWUEK5I6MA2BHADOMR` |
| TCASH SAC | `CBS7VFVVGF4MRHEF6FNBUNG6ZARMWRI5FA3BVOL5KPWE3AWMKLCKRLHU` |
| title-desk (admin `tidelock-desk` `GCIDICGQ7STMXYFRRLKDEEPFHXHLSCNZRR6G2DPF37VFRPUMJHTMGUZ6`) | `CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ` |
| title-desk wasm hash (deployed in the recorded gate (f) run) | `7ecdc6fdf086081f2a03aa410362b02109f1d25ae6d029fb2232fe55bb80c0f7` |
| historical title-escrow wasm hash (fixed in the recorded gate (f) desk; matched the fixture at commit `1d751e1`) | `c4e8da4c22d7e5d997576cc462d5ab9fa6b2dafcda73713830cdc6e5bf6b6aea` |
| current title-escrow fixture in this checkout | `5d5b2b23fc0e2654cbef673cc2b10030e5bebed35dd4fb40564a3af5abdb611c` |

The two title-escrow hashes are different artifacts: `c4e8da4c...` is the historical artifact used by the recorded gate (f) run and the fixture at `1d751e1`, while `5d5b2b23...` is `contracts/title-desk/testdata/title_escrow.wasm` in this checkout. The recorded gate (f) run also predates the current `IssuerUnderwriter` checks in `title-desk`. Do not equate the two hashes or claim the testnet deployment matches the latest source. See [docs/integration.md](docs/integration.md#3-version-and-artifact-compatibility) for the full version table.

Title-mode escrows and case transactions:

| Case | Escrow | Verdict | Tx hash |
|---|---|---|---|
| 5, happy path | `CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX` | Delivered | `9ae8a584d1c5f59057b5f8d51dd4625e6116a1f19ef4100b1af1745788530272` |
| 1, sell-offer forgery | `CA7U5XLM5BI2W2NVB7JM2IFGSYRTUKHCRRSYWIJQFAKHDMAXOTDR2PVO` | UnderwriterSide (#10, #10) | `b564e7d96140c07684042ed736f40058f74a7e0ac4033752b7dde038394a26ec` |
| 2, buyer trustline limit 500 | `CADU7A3NYPLRTGPX7ZNLSENGG6SGXASQGCRWTGRSQ5XUG2SIE3QUIWZW` | BorrowerSide (#10, #9001) | `42628804c5125272dd979bc0040ce8db42ad541c92d3523af929dabba30b00ab` |
| 3, buyer has no trustline | `CB2JWLSAUJZXQ77QKDRNZBPHPY5C7WWOTK2IIG2HRVVRZPU74DJPWLRY` | BorrowerSide (#13, #9001) | `e29aa7c6c71b2258178f4d77d901144ed6a9b9f179c2a42b52e82148757631ec` |
| 4, underwriter is issuer | `CCNEDNIOKBUJ44PH4HHO7O4X6XHRI5T3BDMAN3AYFQRLVEHUK5RGWT2Z` | Delivered (it mints) | `d5e564820de86ef942595d578a7d11a012e2759a789748b25b72b87012c98570` |
| 5 retry | (same escrow as case 5) | Inconclusive (#9003) | `1f760fdad833b6bfc836d9f040b37bf7f74307b2aea6ec318659504fce4c9809` |
| stray escrow not opened by desk | `CDGF5GTEXME76IUQWGS2XWVBKQRATV36QDXLIJVZ5QTE52T2R7NOQ2IF` | rejected 9101 in simulation, no tx | none |

### Key transaction hashes

Gate (a) (`scripts/testnet/gate_a.txs`):

| Step | Tx hash |
|---|---|
| `gated_issuer_flags` | `a79db03c4d312d957d5b8a218fca153a1ce1d718fbf5457208bf008350d52c00` |
| `gated_sac_deploy` | `2dd5775fb17cca5e57d6e361c0faf8b9b8437afa92d9883c9c626dfbad38423b` |
| `holder_authorize` | `61229a43bf5a9b858a1d170c59aa8e2ad1184a8bfbfa8c294896d7a723cdedd5` |
| `holder_mint_tgate` | `560ab6330da65644ecab9a9a57ba2b34c064b76646ca252c1a6d8ced653a66e2` |
| `oracle_deploy` | `c2793276644155e564f5d468caa5026d2661756bdbe768b8d5fddefc8f451bab` |
| `oracle_set_data` | `976fa1a65a22815920f5bf5dea506c6a4a2ceec11c1630f6e6ab82475366b4d2` |
| `pool_deploy` | `5402982af7295da7fb73d40d5529d69ba58a74714d60f9fa5bb2b60c72be275f` |
| `pool_set_usdc` | `7263ec9bd16e314c91b0c612a53f93f359022fd9210bb2c5e201e3002cec2e10` |
| `pool_set_gated` | `1b739bc2a3aaccce035919ca4fbf0ad379b0f2eee5a45270e8267de01b63c93c` |
| `gated_authorize_pool` | `f3d318c48f7a22d31017f32d07e14348be9a121a6a67b462362f174b40f4f3f0` |
| `pool_set_status_0` | `574a66c818bdac941ed7c84c88028c2ad1199f3077b44968bb48658dc915fb09` |
| `pool_supply_usdc` | `54b8f17c49c0db79efed40d4e72b0b65aa5a00403358f943542aee918e107c2c` |
| `pool_collateral_and_borrow` | `896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405` |

Gate (f) setup (`scripts/testnet/gate_f.txs`):

| Step | Tx hash |
|---|---|
| `escrow_upload` | `652642ff6ca504e2881d436ac93846925230988b04216652b92993e7f24778e4` |
| `desk_upload` | `97cadebd19947d4f473b87873fc81a6fd0e388700fc4951715b09d0acb82f93b` |
| `desk_deploy` | `2a3c65072846b49d0e8687aa60b60745bc42adb8349951487dc484a7fe9bdfe1` |
| `stray_escrow_deploy` | `c9dedc988e3c093132db16dce3c0909758aa6c66f462b0d396f2b6c60ced461b` |

## Version and artifact compatibility

The testnet deployment does not match the latest source everywhere. Keep these differences visible:

| Artifact | SHA-256 | Status and difference |
|---|---|---|
| Historical title-escrow (recorded gate (f)) | `c4e8da4c22d7e5d997576cc462d5ab9fa6b2dafcda73713830cdc6e5bf6b6aea` | Matched the fixture at `1d751e1`; recorded evidence preserved in [docs/testnet/gate-f.md](docs/testnet/gate-f.md). |
| Current title-escrow fixture | `5d5b2b23fc0e2654cbef673cc2b10030e5bebed35dd4fb40564a3af5abdb611c` | `contracts/title-desk/testdata/title_escrow.wasm` in this checkout. |
| Deployed testnet title-desk | `7ecdc6fdf086081f2a03aa410362b02109f1d25ae6d029fb2232fe55bb80c0f7` | Historical gate (f) deployment; current source adds `IssuerUnderwriter` checks not exercised there. |
| Deployed testnet NOTE | `7ced86fcf8dbbd1140d4e4a99d63266ab738addeac058582571ce4cdd3d5a26d` | Built before commit `66f94c5` (merged in `35107d3`); rejects negative but not zero amounts, can check direction/registration/allowance before amount, no admin or upgrade path. |
| Current covered-escrow fixture | `8d3640f299c4ef66f49e006d04283a21dd164a728e1513cd92318899f9977bd8` | `gates/testdata/covered_escrow.wasm` in this checkout. |
| Testnet cover, covered escrow and governor | Not deployed yet. | `cover.open_loan` deploys each covered escrow from the buyer's own loan counter hashed with the buyer address, while `cover.loan_at(index)` lists every loan in opening order. The 26 December pool's price feed has 7 decimals and it lists the raw shares, so with the frozen contracts it cannot run a covered loan. Covered loans will run on a new pool with a price feed of at least 14 decimals; that pool is not deployed yet. |
| Pinned Blend v2 wasm | `blend-wasm/SHA256SUMS` (pool `a41fc53d...ec1350e`) | Unmodified; never edit. |

## Security properties

Each property is tied to the test that proves it. Unless noted, tests are in `gates/src/attacks.rs`, `gates/src/covered.rs` or `gates/src/pool_status.rs`; other files are named.

- **In the covered flow, GATED stays in the per-loan escrow and never reaches an unapproved holder or the pool.** `outsider_fill_cannot_take_note_or_gated`, `unauthorized_outsider_cannot_register_or_withdraw_note`, `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`).
- **NOTE moves only between the pool and registered holders, and only the holder can burn its NOTE for redemption.** `outsider_fill_cannot_take_note_or_gated`, `redeem_stranger_cannot_burn_holders_note`, `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`). NOTE implements SEP-41 token operations but its standard token event stream is not yet complete.
- **For new loans, `mint_for` requires a registered escrow and caps its outstanding NOTE at the GATED it holds. `cancel_redeem` re-mints exactly the NOTE the holder burned when requesting redemption. `burn_from` requires both the minter and the spender. NOTE rejects negative and zero amounts on `transfer`, `transfer_from`, `burn`, `burn_from` and `mint` before checking allowance, registration or direction. The cover rejects zero and negative mint, burn and redemption amounts.** `note_without_gated_cannot_be_minted`, `negative_amounts_are_rejected` (`contracts/note`), `zero_amounts_are_rejected_everywhere`, `amounts_sweep_rejects_negative_and_zero`, `negative_rejected_before_allowance_and_registration_checks` (`contracts/note/src/props.rs`).
- **NOTE cannot be borrowed.** `note_cannot_be_borrowed`, `note_unborrowable_with_zero_l_factor_alone`, `dust_note_borrow_fails`; the control `note_borrow_succeeds_when_lfactor_nonzero_control` shows the same borrow succeeds when `l_factor` is nonzero. The loan guards are `open_rejects_borrowable_note_reserve` and `open_loan_rejects_borrowable_note_reserve`. NOTE's `b_rate` stays one because a zero-`l_factor` reserve cannot borrow, Blend rejects lowering a listed `l_factor` back to zero (#1202), and an auction lot equals the escrow's bToken collateral: `note_b_rate_stays_one_with_zero_l_factor`, `listed_note_l_factor_cannot_return_to_zero`, `auction_lot_matches_escrow_b_token_collateral`.
- **The pool admin is the governor, cannot make NOTE borrowable or hand the admin role to another address, refuses assets other than NOTE and cash, keeps listed cash `util` and rates equal so Blend cannot reset `ir_mod` and keeps `reactivity` equal because it controls how fast a high `ir_mod` falls, accepts only the stored pool, refuses a pool that lists any other asset, cancels queued updates for listed assets, NOTE and cash, and enforces bounds on listed reserve fields. The owner may lower `backstop_take_rate` or keep it equal, never raise it.** `governor_rejects_borrowable_note_reserve`, `governor_cannot_transfer_admin`, `open_loan_requires_governor_admin`, `pre_handover_queued_note_update_is_neutralised`, `note_reserve_change_cannot_block_live_loans`; governor unit tests `rejects_borrowable_note_reserve`, `accept_admin_cancels_unlisted_note_and_cash_queues`, `accept_admin_refuses_another_pool`, `only_active_status_and_owner_auth` (`contracts/pool-governor`); governor attack tests in `gates/src/governor_attacks.rs` (`note_collateral_cut_cannot_force_liquidation`, `cash_rate_hike_cannot_bury_loan`, `cash_rate_parameters_cannot_move_because_a_change_resets_ir_mod`, `update_pool_cannot_raise_min_collateral_or_cut_positions`, `pre_handover_applied_note_update_blocks_handover`, `accept_admin_cancels_every_pending_update`, `accept_admin_refuses_governor_for_other_note`, `accept_admin_refuses_governor_for_other_cash`, `accept_admin_refuses_pool_with_third_listed_asset`, `accept_admin_queue_and_list_on_setup_pool_with_no_reserves`, `update_pool_backstop_take_rate_only_stays_equal_or_falls` and the `stranger_cannot_*` auth tests).
- **A reserve backs one loan only, and a funded escrow can be canceled by the buyer and never opened later.** `second_loan_needs_its_own_reserve`, `buyer_can_cancel_funded_escrow`; direct-collateral escrow: `reserve_covers_one_loan_only`, `buyer_can_cancel_unopened_direct_escrow`, `opened_loan_cannot_be_cancelled` (`gates/src/gate_cd.rs`).
- **A covered loan exits in one call (`repay` or `settle`), including with a live auction, after a full or partial liquidation, with zero debt left, once the escrow has no Blend debt, or while the pool is on ice or frozen; a young second auction never settles over locked NOTE.** `open_then_settle_with_live_auction_buyer_claims_gated`, `repay_clears_live_auction_and_returns_gated`, `open_then_borrower_repays_gets_gated_back_buyer_gets_reserve`, `young_second_auction_never_settles_over_locked_note`, `full_outside_fill_before_maturity_stranger_settles_and_buyer_claims_reserve`, `stranger_settles_zero_debt_with_collateral_left_before_maturity` (`gates/src/covered.rs`), `deterministic_young_second_auction_never_settles_over_locked_note` (`gates/src/invariants.rs`), `full_liquidation_fill_still_settles`, `zero_debt_with_collateral_still_settles`, `decayed_bid_partial_fill_settles_through_bad_debt`, `early_then_late_partial_fills_do_not_settle_over_live_debt` (`gates/src/pool_status.rs`); direct-collateral: `covered_exit_no_auction_is_one_call`, `covered_exit_with_open_auction_is_one_call` (`gates/src/gate_cd.rs`); on-ice/frozen: `on_ice_with_live_auction_still_repays`, `frozen_with_live_auction_still_repays_one_block_in`, `on_ice_with_live_auction_still_settles`, `frozen_with_live_auction_still_settles`, `on_ice_stale_auction_settles_through_del_auction`, `active_auction_boundaries_repay_and_settle`, `on_ice_auction_boundaries_repay_and_settle`, `frozen_auction_boundaries_repay_and_settle`, `zero_bid_reaches_zero_at_block_400`, `same_ledger_auction_repay_succeeds_active_and_waits_one_ledger_on_ice_or_frozen`, `partial_percent_auction_repay_needs_a_one_stroop_margin` (`gates/src/pool_status.rs`).
- **A stranger cannot force a healthy loan to exit.** `stranger_cannot_force_healthy_exit`; direct-collateral: `stranger_cannot_force_a_healthy_loan_to_exit` (`gates/src/gate_cd.rs`).
- **A revoked buyer cannot block settlement, and a buyer cannot block repayment by refusing the reserve.** `revoked_buyer_cannot_block_settlement`, `buyer_cannot_block_repay_by_refusing_reserve`; direct-collateral: `revoked_buyer_repay_succeeds_and_new_auction_fails` (`gates/src/gate_cd.rs`).
- **Settlement and repayment can close with the cover or escrow deauthorized.** Cover deauthorization defers orphan sync only when sync requires a positive GATED transfer. Orphans with zero backing still enter the pool. Escrow deauthorization also defers the borrower's GATED return on repayment until `withdraw_gated()` can transfer it. `repay_succeeds_with_escrow_deauthorized`, `partial_clawback_does_not_strand_deferred_borrower_gated`, `partial_clawback_withdraw_before_orphan_sync`, `partial_clawback_sync_before_withdraw` (`gates/src/covered.rs`). `settle_succeeds_with_cover_deauthorized`, `settle_succeeds_with_escrow_deauthorized`, `repay_succeeds_with_cover_deauthorized`. `open_loan` still fails with `NotAuthorized` if the cover is not authorized on GATED (`open_loan_rejects_unauthorized_cover`).
- **A clawback on one loan does not touch other borrowers or buyers.** `clawback_on_one_loan_is_isolated`.
- **Orphaned NOTE joins one shared redemption pool on successful sync. Sync is permissionless and idempotent, and the completion rate reflects the synced pool.** `orphaned_note_redeems_from_shared_pool`, `clawback_loss_is_shared_pro_rata`, `rounding_never_overpays`, `open_loan_orphans_join_pool_before_settlement`, `sync_orphans_is_idempotent`, `sync_orphans_after_partial_fill`, `cover_clawback_loss_is_shared_pro_rata`, `open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata`, `pool_orphans_and_sync_orphans_auth`, `pool_orphans_cap_boundaries_authorized`.
- **Redemption is a delayed two-step request with a minimum payout, only the holder can request it, and both steps emit events (`redeem_requested`, `redeem_completed`). The holder can cancel a pending request and recover their NOTE (`redeem_cancelled`).** `holder_can_cancel_impaired_redemption`, `cancel_redeem_then_request_starts_fresh_delay`, `stranger_cannot_cancel_redeem`. `redeem_delay_and_min_payout`, `redeem_zero_payout_reverts_and_stranger_can_complete_for_holder`, `redeem_stranger_cannot_burn_holders_note`, `redeem_cannot_drain_unsettled_backing`, `redeem_request_and_completion_emit_events`.
- **Foreign NOTE sent into an escrow cannot lock that loan's repayment or settlement.** `foreign_note_cannot_lock_settlement`.
- **NOTE can deploy without the minter's authorization, and a redeemer registers only if the issuer has authorized it on GATED.** `note_deploys_without_minter_auth`, `unauthorized_outsider_cannot_register_or_withdraw_note`.
- **Repay and settle accounting is exact, including the constant signed `max_topup` pulled once after the expected-shortfall check and refunded unused, the bad-debt top-up before the fill, and the one-stroop repay margin for partial-percent auctions.** `repay_below_debt_fails_cleanly`, `repay_max_amount_absorbs_accrued_interest`, `settle_with_topup_covers_accrued_interest`, `settle_with_topup_too_low_fails_cleanly`, `settle_topup_auth_survives_interest_normal_path`, `settle_topup_auth_survives_decaying_bad_debt_bid`, `settle_topup_auth_survives_on_ice_and_frozen_live_auction` (`gates/src/covered.rs`), `bad_debt_settle_pulls_topup_before_filling_a_bid_above_cash`, `partial_percent_auction_repay_needs_a_one_stroop_margin` (`gates/src/pool_status.rs`).
- **Title mode: only the desk can call the escrow, `probe` changes nothing, `pull` runs once, and inputs are validated (including nonzero pay and shares).** `only_desk_can_call`, `probe_reverts_with_probe_ok_and_changes_nothing`, `pull_only_happens_once`, `unauthorized_contract_can_be_spender`, `negative_pay_is_rejected`, `constructor_rejects_negative_shares`, `constructor_rejects_zero_shares` (`contracts/title-escrow`); `pay_rejects_zero_amount`, `pay_rejects_negative_amounts_sweep`, `pull_runs_at_most_once_across_call_orders`, `pull_retries_after_failure_then_runs_once`, `entry_points_reject_strangers_and_change_nothing` (`contracts/title-escrow/src/props.rs`).
- **Random operation sequences preserve the covered-loan invariants and liveness.** `covered_loan_invariants_two_loans_seed_a`, `covered_loan_invariants_three_loans_seed_a`, `covered_loan_invariants_two_loans_seed_b`, `covered_loan_invariants_three_loans_seed_b` (`gates/src/invariants.rs`); NOTE property test `random_operation_sequences_preserve_supply_holding_and_allowances` (`contracts/note/src/props.rs`); title-desk property test `random_fake_outcomes_are_total_and_sound` (`contracts/title-desk/src/props.rs`).
- **Title mode: fault attribution has one verdict per cause, and everything else stays inconclusive.** `delivered`, `borrower_deauthorized_is_borrower_side`, `underwriter_frozen_is_underwriter_side`, `shares_moved_is_underwriter_side`, `allowance_revoked_is_underwriter_side`, `retry_after_delivery_is_inconclusive`, `host_error_is_inconclusive`, `non_allowlisted_code_is_inconclusive`, `probe_fallthrough_is_inconclusive`, `unregistered_escrow_is_rejected`, `non_sac_asset_is_rejected`, `admin_cannot_be_underwriter`, `actual_issuer_cannot_underwrite_after_admin_handover`, `open_escrow_needs_admin_and_records_escrow`, `only_admin_can_deliver` (`contracts/title-desk`); escrow-side probes `allowance_expired_is_underwriter_side`, `clawback_at_underwriter_is_underwriter_side` (`contracts/title-escrow`).

### Attack tests in `gates/src/attacks.rs`

| Test | What it pins |
|---|---|
| `outsider_fill_cannot_take_note_or_gated` | Partial auction fill leaves NOTE at the outsider's position; outsider cannot withdraw NOTE (`NotAllowed`); buyer gets only GATED above orphaned NOTE. |
| `second_loan_needs_its_own_reserve` | One escrow's reserve cannot fund a second loan; the same escrow cannot open twice. |
| `revoked_buyer_cannot_block_settlement` | Settle succeeds after issuer revokes buyer; claim delivers cash, holds GATED and emits `gated_held`. |
| `stranger_cannot_force_healthy_exit` | Non-borrower `settle` before maturity on a loan with debt and no live auction fails `NotSettleable`. |
| `clawback_on_one_loan_is_isolated` | Clawback on loan A does not affect loans B and C; cover refuses further NOTE without GATED backing; buyer A gets cash only. |
| `note_without_gated_cannot_be_minted` | `mint_for` requires a registered escrow and caps its outstanding NOTE at the GATED it holds. Zero and negative amounts fail. |
| `orphaned_note_redeems_from_shared_pool` | Partial fill's NOTE is pooled on settlement; issuer-approved, registered redeemer withdraws NOTE and redeems at the pool rate; buyer claims the rest. |
| `clawback_loss_is_shared_pro_rata` | After two full fills, a clawback on one loan is shared equally by both orphaned-NOTE holders. |
| `rounding_never_overpays` | Redemption rounds down; the pool never pays out more GATED than it holds. |
| `full_liquidation_fill_still_settles` | Full fill leaves zero escrow debt and collateral; borrower or stranger can `settle`, or the borrower can `repay`; backstop carries unpaid debt; liquidators redeem. |
| `zero_debt_with_collateral_still_settles` | A 0.85 price full fill leaves zero debt but some collateral; settle and repay still work, and leftover GATED after a debt-free settle is reserved for the borrower. |
| `unauthorized_outsider_cannot_register_or_withdraw_note` | Issuer-unauthorized outsider fails `register_redeemer` (`NotAuthorized`) and cannot withdraw NOTE (`NotAllowed`). |
| `redeem_cannot_drain_unsettled_backing` | NOTE from an open loan with no pooled backing cannot request redemption; after settlement pools the orphans the request succeeds. |
| `note_cannot_be_borrowed` | With NOTE `l_factor` zero, borrowing NOTE from the pool fails even with USDC collateral. |
| `note_borrow_succeeds_when_lfactor_nonzero_control` | Control: with `l_factor` 0.9 the same NOTE borrow succeeds, showing the guard is `l_factor`. |
| `note_unborrowable_with_zero_l_factor_alone` | Zero `l_factor` alone blocks dust and normal NOTE borrows even when `util` and `max_util` would allow them. |
| `dust_note_borrow_fails` | A 1-stroop NOTE borrow fails under the shipped zero-`l_factor` config. |
| `open_loan_rejects_borrowable_note_reserve` | `cover.open_loan` fails `NoteBorrowable` before moving the buyer's reserve when NOTE `l_factor` is nonzero. |
| `buyer_can_cancel_funded_escrow` | Only the buyer can cancel a `Funded` escrow; reserve returns; cancel fails on `Open`; settled escrow cannot reopen or claim. |
| `open_rejects_borrowable_note_reserve` | `escrow.open` fails `NoteBorrowable` before moving GATED; the same open succeeds at `l_factor` zero. |
| `foreign_note_cannot_lock_settlement` | Foreign NOTE withdrawn into a live escrow does not block repay or settle and does not change the buyer's payout. |
| `governor_rejects_borrowable_note_reserve` | Governor rejects a NOTE reserve config with nonzero `l_factor`; zero-`l_factor` NOTE and permitted cash updates pass; the governor unit test `rejects_borrowable_note_reserve` checks that other assets fail `UnsafeReserve`. |
| `governor_cannot_transfer_admin` | Governor exposes no `propose_admin`; the pool admin cannot propose a new admin directly. |
| `open_loan_requires_governor_admin` | Cover refuses `open_loan` (`NotGovernor`) until the pool admin is the configured governor. |
| `pre_handover_queued_note_update_is_neutralised` | `accept_admin` cancels a NOTE update queued before handover; it cannot apply after the timelock; loans still open. |
| `note_reserve_change_cannot_block_live_loans` | Attempts to re-enable NOTE borrowing, change status and change other admin parameters leave NOTE `l_factor` zero and live loans repay and settle. |
| `open_loan_rejects_unauthorized_cover` | Cover fails `open_loan` (`NotAuthorized`) when the issuer has not authorized it on GATED. |
| `settle_succeeds_with_cover_deauthorized` | With the cover deauthorized, settle still succeeds; orphans stay outstanding and reserved; after reauthorization `sync_orphans` pools them. |
| `settle_succeeds_with_escrow_deauthorized` | With the escrow deauthorized, settle succeeds; claim pays cash and holds all GATED until reauthorization and sync; then claim pays the remainder. |
| `repay_succeeds_with_cover_deauthorized` | With the cover deauthorized, repay succeeds and borrower gets GATED above orphans; later sync pools orphans. |
| `open_loan_orphans_join_pool_before_settlement` | An open loan's orphans can be synced into the shared pool before settlement; after a clawback both holders get half regardless of redemption order. |
| `sync_orphans_is_idempotent` | Anyone can call `sync_orphans` with no auth; a second call changes no balances. |
| `sync_orphans_after_partial_fill` | Sync records exact orphans after partial fills; later repay and settle do not double count; both liquidators redeem in full. |
| `cover_clawback_loss_is_shared_pro_rata` | A clawback on the cover's pooled GATED halves the rate for both holders; a later healthy loan joins an empty pool at par. |
| `note_deploys_without_minter_auth` | NOTE deploys with no auth entries; the constructor fixes the minter in config, and only the minter can mint or register (`contracts/note/src/lib.rs:275-323`). |
| `pool_orphans_and_sync_orphans_auth` | `cover.pool_orphans` needs the registered escrow's auth; stranger and no-auth calls fail; unregistered address fails `NotEscrow`; anyone can call `sync_orphans`. |
| `pool_orphans_cap_boundaries_authorized` | `cover.pool_orphans` rejects one above the escrow's orphan count (`ExceedsOutstanding`) without moving accounting, accepts the exact count, and pools an impaired escrow with zero GATED backing after a clawback. |
| `note_burn_from_needs_minter_and_cannot_strand_backing` | A holder acting as its own approved spender cannot call `burn_from` without the minter's authorization; its NOTE balance and the shared pool do not change. |
| `redeem_stranger_cannot_burn_holders_note` | A stranger cannot request redemption of another holder's NOTE; `request_redeem` needs holder auth. |
| `open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata` | A clawback and an open loan's sync during the one-day delay set the lower rate before completion; both holders get half; pending cap is enforced. |
| `redeem_delay_and_min_payout` | Completion before 17,280 ledgers fails `RedeemTooEarly`; payout below `min_payout` fails `PayoutBelowMin`; a second request fails `RedeemPending`. |
| `redeem_zero_payout_reverts_and_stranger_can_complete_for_holder` | Zero pool yields `ZeroPayout` and the request stays pending; a stranger with no auth can complete another holder's request, paying only the holder. |
| `holder_can_cancel_impaired_redemption` | After a clawback leaves the payout below the holder's floor, cancellation restores the burned NOTE and releases the pending reservation. |
| `stranger_cannot_cancel_redeem` | A stranger cannot cancel another holder's request. |
| `cancel_redeem_then_request_starts_fresh_delay` | A new request after cancellation starts a fresh redemption delay. |
| `buyer_cannot_block_repay_by_refusing_reserve` | Buyer lowering its USDC trustline limit cannot block repay; reserve stays in escrow with `cash_held`; claim retries after the limit is restored. |
| `decayed_bid_partial_fill_settles_through_bad_debt` | 99% fill at 0.90 (at 299 elapsed auction ledgers, 300 ledgers after creation) leaves 10 GATED and 425.0427129 USDC debt; settle fills through the cover, buyer pays 4.2925022 USDC and gets 10 GATED, and the backstop carries 4,207,500,000 dTokens of residual debt (debt accounting units, about 420.7502 USDC equivalent; a debt the backstop now carries that becomes a loss for depositors when the bad-debt auction runs). |
| `redeem_request_and_completion_emit_events` | `request_redeem` emits `redeem_requested` with holder topic and amount/min_payout/ready_ledger; `complete_redeem` emits `redeem_completed` with holder topic and payout. |
| `note_b_rate_stays_one_with_zero_l_factor` | A zero-`l_factor` NOTE reserve cannot borrow and pays no interest; `b_rate` and `d_rate` stay `SCALAR_12` over 100,000 blocks. |
| `listed_note_l_factor_cannot_return_to_zero` | Blend rejects lowering a listed NOTE reserve's `l_factor` from 0.9 back to 0 with error #1202. |
| `auction_lot_matches_escrow_b_token_collateral` | With `b_rate` one, a user-liquidation auction lot equals the escrow's Blend collateral bTokens after a partial fill. |
| `bad_debt_settle_pulls_topup_before_filling_a_bid_above_cash` | A full-reserve loan whose decayed bid exceeds escrow cash checks the expected 9.0785685 USDC shortfall against `max_topup`, pulls the constant `max_topup` once before the fill, and refunds the unused part; `max_topup` one stroop lower fails `TopupTooLow` and leaves the loan `Open`. |

## Known limits

- **No guaranteed exit price, return or delivery.** A buyer commits reserve cash with conditional settlement expenditure and recovery. Settlement is available to the borrower at any time and to anyone else after maturity, while a liquidation auction is live, or when the escrow has no Blend debt, subject to funding and pool state; on an on-ice or frozen pool, ordinary exits with a live auction wait during elapsed ledgers 201-499 (`AuctionDecaying`). A liquidation fill does not eliminate debt: it moves matching debt to the filler and can move residual debt to Blend's backstop. Delivery can remain pending until the issuer authorizes the recipient and backing conditions permit it.
- **NOTE event compatibility is incomplete.** NOTE implements the token operations but does not publish the standard Stellar token event stream required for full SEP-41 event compatibility; downstream indexers must not assume standard token events. The current source is also not what is deployed on testnet (see version table above).
- **Pooled custody and synchronized losses.** The cover holds the shared redemption pool's GATED in one market-wide custody balance, not per-loan buckets. A clawback from the cover's pooled GATED lowers the rate immediately; a loss from an unsynchronized escrow enters the shared rate only after that loan's orphans are successfully synced (`sync_orphans`). Until sync, that loss is not part of the shared rate. The delay allows impaired loans to synchronize. Completion uses the backing and orphan totals already synchronized. An independent caller can complete a ready redemption before other losses enter the pool. Borrowers and buyers stay isolated per loan (`clawback_on_one_loan_is_isolated`), but orphaned-NOTE holders are not.
- **Orphaned NOTE can be borrowed against until redeemed.** NOTE's `c_factor` starts at 0.90 and the governor may only raise it, so a liquidation filler that holds a seized NOTE position can use it as Blend collateral to borrow other assets until the NOTE is redeemed. `l_factor` zero stops the NOTE reserve itself being borrowed out of the pool; it does not stop a holder using NOTE collateral. After a take-back leaves NOTE with nothing behind it, Blend still counts NOTE as collateral until borrowing is switched off; queue the USDC reserve with `enabled = false` (Blend applies this after its timelock), and the loss falls on the backstop and then lenders.
- **Shared pro-rata redemption.** Holders redeem from one market-wide pool at `amount * pooled_gated / pooled_notes`, rounded down. A clawback from an escrow affects the shared rate once that loan's orphans are synced. A clawback from the cover's pooled GATED affects the rate immediately. Borrowers and buyers are isolated per loan (`clawback_on_one_loan_is_isolated`), but orphaned-NOTE holders are not.
- **Redemption delay and cancellation.** `request_redeem` burns the holder's NOTE immediately. Completion pays the rate after 17,280 ledgers. If the pool is empty or the payout is below the holder's `min_payout`, `complete_redeem` reverts and the request stays pending. The holder can recover the burned NOTE with `cancel_redeem(holder)` and submit a fresh request with a new delay.
- **Issuer actions each loan needs.** The issuer must set auth required, revocable and clawback on GATED; authorize the cover once on GATED; authorize each new loan escrow on GATED so it can hold GATED (the test fixture does this in `CoverFixture::open_loan`); and authorize a liquidation filler on GATED before the filler can register as a redeemer and redeem orphaned NOTE. `open_loan` fails with `NotAuthorized` if the cover is not authorized (`open_loan_rejects_unauthorized_cover`). A revoked or deauthorized buyer still gets its cash; the GATED stays in the escrow and emits `gated_held` until the issuer re-authorizes it.
- **Pool governor scope.** The governor in this checkout blocks NOTE `l_factor != 0`, limits listed NOTE changes to `supply_cap`, `enabled` and a higher `c_factor`, refuses any asset other than NOTE and cash with `UnsafeReserve`, keeps listed cash `util`, rates, `decimals` and `index` equal while `c_factor` and `l_factor` may only rise and `max_util` may only fall (Blend resets `ir_mod` on `util` or rate changes), keeps `reactivity` equal because it controls how fast a high `ir_mod` falls, bounds `update_pool` (`min_collateral` only falls, `max_positions` only rises, and `backstop_take_rate` only stays equal or falls), accepts only `set_status(0)` (Blend can independently enter statuses 3 and 5), cancels queued reserve updates for the listed assets, NOTE and cash on `accept_admin` (a queued first listing of another asset survives), refuses a different pool with `PoolAlreadySet` (6), refuses a pool that lists any asset other than NOTE or cash, refuses a pool whose listed NOTE already has nonzero `l_factor`, and cannot hand the admin role away. Check cash `util`, rates and `reactivity` before listing cash on a fresh pool, since they can never change after listing; after handover, read the queue events, cancel other assets with `cancel_set_reserve`, and confirm the list is exactly USDC and NOTE before funding. It takes the cash asset in its constructor and exposes `note()`/`cash()` getters checked by `cover.open_loan`. These policies are pinned by `gates/src/governor_attacks.rs` and the governor unit tests; findings F9-F11 in `SECURITY.md` are fixed.
- **Blend pool status and backstop.** Pool liveness depends on the Blend backstop staying above its threshold and on queued backstop withdrawals staying below 50%. If the threshold falls below 100% or queued withdrawals reach 50%, anyone can call `update_status` and move the pool from active to on-ice (status 3); in the local tests, 60% queued from status 1 moves it to frozen (status 5). Whoever can queue half the backstop can block exits for a live auction from ledger 201 to 499 (`AuctionDecaying`); the operator must hold more than half the backstop and never queue it, and the keeper must settle every live auction within 200 ledgers. The on-ice/frozen live-auction fix (F12) is in this checkout: `repay` and `settle` still exit a loan with a live auction by clearing it in measured phases (up to block 200 the cover fills at the whole bid; 201-499 on ice or frozen wait with `AuctionDecaying`; 500 and after use `del_auction` then exit at the full debt; an active pool takes the normal path at every boundary). For a qualifying bad-debt cover fill the bid reaches zero from block 400 and Blend moves residual debt to the backstop. Perihelion does not insure the backstop. Tests are in `gates/src/pool_status.rs` and `gates/src/attacks.rs`.
- **NOTE amount validation and the testnet NOTE build.** In this checkout NOTE rejects negative amounts (`NegativeAmount` #5) and zero amounts (`ZeroAmount` #6) on `transfer`, `transfer_from`, `burn`, `burn_from` and `mint`, and checks the amount before transfer-direction, registration or allowance checks (`contracts/note/src/lib.rs:128-139`, `216-258`, `298-307`); `approve` allows zero to revoke an allowance and rejects negative. The testnet NOTE deployed in this checkout (tx `4af80239b0d1a2ffe4f158061f9d1ea8c601303a79ad8d09183a974e20edab4b`, wasm `7ced86fcf8dbbd1140d4e4a99d63266ab738addeac058582571ce4cdd3d5a26d`) was built before commit `66f94c5` (merged in `35107d3`) added the NOTE validation changes, so it rejects negative amounts but does not reject zero amounts, and direction/registration/allowance checks can fail before the amount check; it has no admin setter or upgrade path. The cover's `mint_for` and `burn_for` reject zero and negative amounts (`note_without_gated_cannot_be_minted`), and `request_redeem` rejects `amount <= 0 || min_payout < 0`. `NOTE.burn_from` requires both the minter and the spender, so a holder's approved spender cannot burn NOTE or strand backing alone (`burn_from_requires_minter_and_spender`, `note_burn_from_needs_minter_and_cannot_strand_backing`).
- **Testnet backstop funding.** The gate (a) backstop was funded through Blend's testnet faucet in a way Blend does not intend: the endpoint is meant for the Blend UI, and the run claimed from 25 throwaway accounts (`tidelock-f1` to `tidelock-f25`) plus one manual claim, then pooled the assets into one account and deposited them as backstop LP shares. The assets are testnet tokens with no value, but this is not how the faucet is meant to be used. [docs/testnet/gate-a.md](docs/testnet/gate-a.md) states this in full. The backstop LP has no withdrawal queued; withdrawing requires Blend's 17-day queue (`Q4W_LOCK_TIME`).
- **Testnet coverage so far.** The recorded testnet runs in this checkout cover gate (a) (a pool on the official factory with TGATE and USDC, with raw TGATE listed), gate (f) (title mode) and gate (ctl) (issuer controller on a fresh `TCTL` asset with a stand-in cover). The testnet NOTE contract is deployed at `NOTE_ADDR` (tx `4af80239…`, wasm `7ced86fc…`, built before the commit `66f94c5` NOTE validation changes); the NOTE reserve was queued on 2026-12-19 (tx `e553a00ec7752c82f66fcdf46af26b90916b407faadc9fa5eeed3ae30b062bec`, ledger 6332884, queued at `2026-12-19T13:47:55Z`) and unlocks at `2026-12-26T13:47:55Z` (`scripts/testnet/gate_a.env`); it is not applied yet. The cover, covered escrow and governor are not deployed on testnet and no covered-loan testnet flow transaction is recorded yet. The 26 December pool's price feed has 7 decimals and it lists the raw shares, so with the frozen contracts it cannot run a covered loan; covered loans will run on a new pool with a price feed of at least 14 decimals. The covered flow is tested by local gate tests against Blend's pinned wasm; the local rehearsal on an earlier contract build, before the buyer signature on `open` and the 14-decimal oracle rule, went through the durable pause, redemption request and completion (with `make demo-request` / `make demo-complete`) and title delivery, but its run directory was not kept (`docs/local-demo.md`; `docs/testnet/runbook-dec26.md#local-demo-rehearsal`; the local tx log is gitignored). The keeper's [integration runs](keeper/README.md) were on a local network. The keeper has no testnet deployment. The issuer controller is in this checkout; its testnet pass used a stand-in cover on `TCTL` (`docs/testnet/gate-ctl.md`), and `gates/src/controller.rs` covers it with the real cover locally. The keeper's [long-redemption run](keeper/test/local/long-redeem.result.md) passed on a local Stellar network and also demonstrates redemption completion (`keeper/test/local/long-redeem.result.md:23-32`). Transaction `4deacd86a43ab4f26d2eee283e101148a7b5c4907dfaf883eba556afd11e369a` paid the holder 17.5 GATED at the pro-rata pool rate. The Priority 4 matched experiments were measured in local gate tests against the pinned wasm (see [Measured local experiments](#measured-local-experiments-priority-4)); the public testnet two-loan lifecycle remains pending.
- **Title-mode requirements.** `balance(U) >= N` is not proof of deliverable shares: an open SDEX sell offer locks the underwriter's shares without lowering the Stellar Asset Contract balance, and `docs/testnet/gate-f.md` case 1 shows that pull and probe both fail with the same SAC error #10 while the balance still reads N. The loan flow must check for SDEX liabilities before using title mode. The current desk enforces the SAC admin and issuer checks at `open_escrow` (`admin_cannot_be_underwriter`, `actual_issuer_cannot_underwrite_after_admin_handover`). The recorded testnet gate (f) predates those checks. The desk's admin is trusted to open escrows and to call `deliver`; `title-escrow.pay` exists but no loan flow uses it yet. A production desk also needs the simulation headroom described in `docs/testnet/gate-f.md` (4,096 write bytes and 1,000,000 stroops of resource fee on failed deliveries).
- **No fee, no outside audit and no participants yet.** No contract charges a fee (see [docs/ECONOMICS.md](docs/ECONOMICS.md)). AI agents ran two automated reviews on 19 December 2026. No outside security audit and no human audit have been done. No real issuer, buyer or lender has joined; all test accounts are ours. See [SECURITY.md](SECURITY.md).

## How to run

Run from the repository root in WSL Ubuntu or Linux. CI uses Rust 1.99.1 with the `wasm32v1-none` target and `rustfmt`, and Stellar CLI 30.0.1. Install GNU Make, Git, Python 3 and standard GNU utilities (including `sha256sum` and `cmp`). The scripts use Bash and curl. For the web app, keeper and full clean-clone check, use Node.js 24 and npm 11 with the checked-in lockfiles. The local demos and browser end-to-end tests also need a running Docker daemon.

```bash
rustup toolchain install 1.99.1 --target wasm32v1-none --component rustfmt
rustup override set 1.99.1
stellar --version
```

### Build and test

```bash
export CARGO_TARGET_DIR="$HOME/perihelion-target"
make fmt
make verify
make build
make test
make clean-clone
```

`make verify` checks the pinned Blend hashes, rebuilds the covered-escrow, title-escrow, pool-governor, dealer-holder, cover, note, title-desk, issuer-controller and reserve-quote wasm and compares the covered-escrow, title-escrow and dealer-holder artifacts with their fixtures; it then runs `scripts/verify-release.py` against `deployments/release.json`. `make test` runs the gates with four test threads and then tests the rest of the workspace. Run one Cargo test command at a time per target directory. `make clean-clone` clones the current committed branch into a temporary directory, runs Rust and npm checks, and checks the Make targets and script paths named here. To select a specific ref, run `make clean-clone REF=<commit>`.

The 264 tests in `gates/` (the last recorded run, `cargo test --locked -p gates`, reported all 264 passing; no test log is stored in the repository) include the 52 attack and regression tests in `gates/src/attacks.rs`, the covered-loan tests in `gates/src/covered.rs` (59), the gate tests in `gate_b.rs` (1), `gate_cd.rs` (9) and `gate_e.rs` (1), the Priority 4 matched controls in `audit.rs` (7), the dealer-exit tests in `dealer.rs` (29), the reserve-quote tests in `quotes.rs` (17), the valuation-guard tests in `valuation.rs` (32), the governor attack tests in `governor_attacks.rs` (25), the on-ice/frozen and auction boundary tests in `pool_status.rs` (20), the issuer-controller tests in `controller.rs` (4), and four property tests plus four deterministic cases in `invariants.rs`. The 92 contract unit tests (counted from `#[test]` in `contracts/`; `cargo test --locked --workspace --exclude gates` reported them passing, with no test log stored in the repository) live in `contracts/cover` (1), `contracts/pool-governor` (4), `contracts/note` (19), `contracts/title-desk` (28), `contracts/title-escrow` (21), `contracts/issuer-controller` (15), `contracts/cover-standin` (1) and `contracts/dealer-exit` (3). The NOTE and title property tests are in `props.rs` modules. The gate suite runs against Blend v2's unmodified wasm pinned in `blend-wasm/`; the hashes are in `blend-wasm/SHA256SUMS`. `web/` and `keeper/` each have a Vitest suite run with `npm test`; `keeper/` also has a separate local-network test with `npm run test:integration`. See `web/README.md` and `keeper/README.md`.

After changing a contract whose wasm is loaded by another crate's tests, rebuild and refresh its fixture before testing.

```bash
stellar contract build --locked --package covered-escrow
cp "$CARGO_TARGET_DIR/wasm32v1-none/release/covered_escrow.wasm" gates/testdata/covered_escrow.wasm
stellar contract build --locked --package title-escrow
cp "$CARGO_TARGET_DIR/wasm32v1-none/release/title_escrow.wasm" contracts/title-desk/testdata/title_escrow.wasm
stellar contract build --locked --package dealer-holder
cp "$CARGO_TARGET_DIR/wasm32v1-none/release/dealer_holder.wasm" contracts/dealer-exit/testdata/dealer_holder.wasm
```

### Local demo

```bash
make demo NETWORK=local
```

This runs `bash scripts/demo-local.sh` against an isolated protocol-30 Stellar quickstart container on port 8020. It records local state and receipts separately from testnet; local runs are local evidence, not testnet evidence. The scripts sign `escrow.open` with both the borrower and the buyer and set a 14-decimal price feed. See [the local demo runbook](docs/local-demo.md).

### Testnet demo

```bash
make health NETWORK=testnet MARKET=fresh
make demo NETWORK=testnet MARKET=fresh
make demo-request NETWORK=testnet MARKET=fresh RUN=<run>
make demo-complete NETWORK=testnet MARKET=fresh RUN=<run> REQUEST_TX=<hash>
make demo-issuer NETWORK=testnet MARKET=fresh
```

`make health NETWORK=testnet MARKET=fresh` runs the read-only `scripts/testnet/health.sh` check. Every demo target requires an explicit `NETWORK`. `make demo NETWORK=testnet MARKET=fresh` runs `scripts/demo.sh` using the saved market state and the `perihelion-fresh-*` Stellar CLI identities. Testnet demo commands need `MARKET=fresh`, which uses a separate new pool with only USDC and NOTE and a 14-decimal price feed. The scripts refuse the older pool, whose queued NOTE reserve unlocks at `2026-12-26T13:47:55Z` and cannot host a covered loan with the frozen contracts. When a run is recorded, the commands run both loans, stop at a durable pause after the bidder withdraws NOTE, and write `deployments/runs-fresh/testnet-<run>/` (`run.json`, `journal.jsonl`, archived receipts) and the story hashes in `scripts/testnet/demo.fresh.txs`. `make demo-request NETWORK=testnet MARKET=fresh RUN=<run>` sends the redemption request for that run, and `make demo-complete NETWORK=testnet MARKET=fresh RUN=<run> REQUEST_TX=<hash>` completes it once the 17,280-ledger delay has passed. `make verify-demo NETWORK=testnet MARKET=fresh RUN=<run>` checks the recorded run read-only. `make demo-issuer NETWORK=testnet MARKET=fresh` runs the issuer-loans demo. See the [testnet runbook](docs/testnet/runbook-dec26.md).

### Web app

From the repository root, deploy the local market, then install and run the web app. Open `http://localhost:5173/?network=local` for the local deployment. The live site is `https://perihelion.gudman.xyz`.

```bash
bash scripts/local/deploy.sh
cd web
npm ci
npm test
npm run dev
```

For the browser tests, use a fresh local deployment and run from `web/`. Playwright starts Vite on port 5173 or reuses the running dev server outside CI.

```bash
npx playwright install chromium
npm run e2e -- e2e/local.spec.ts
```

See [web/README.md](web/README.md) for deployment files and the testnet preview.

### Keeper

After `bash scripts/local/deploy.sh` has written `deployments/local.json`, run from the repository root. The local deploy seeds and funds the identity used in this example. Run one pass with `npm run once` or run continuously with `npm run watch`.

```bash
cd keeper
npm ci
npm test
KEEPER_IDENTITY=perihelion-local-stranger npm run once
KEEPER_IDENTITY=perihelion-local-stranger npm run watch
```

The keeper simulates `sync_orphans` before signing. It logs and skips `SyncBlocked` (#9), retries on later cycles if orphans remain, and can sync zero-backed orphans because they need no GATED transfer. See [keeper/README.md](keeper/README.md) for configuration and integration tests.

`npm run reconcile` in `keeper/` produces a read-only issuer and transfer-agent reconciliation report from on-chain contract state and events as `reconciliation.json` and `reconciliation.md` (see [keeper/README.md](keeper/README.md#reconciliation-report)).

### Recorded testnet gates

The gate scripts use Stellar CLI 30.0.1 and the local `tidelock-*` identities (the fresh testnet market uses `perihelion-fresh-*`). They are idempotent by stage and write state and transaction hashes in `scripts/testnet/`.

```bash
bash scripts/testnet/gate_a.sh
bash scripts/testnet/gate_f.sh
```

## Repository layout

```text
.
├── README.md                       this file
├── SECURITY.md                     threat model, invariants, attack test mapping, known limits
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
│   ├── reserve-quote/              experimental local-only compensated reserve quote
│   ├── dealer-exit/                experimental local-only dealer cash exit
│   ├── dealer-holder/              minimal per-quote holder deployed by dealer-exit
│   ├── valuation-guard/            experimental local-only advisory admission wrapper
│   ├── cover-standin/              test-only stand-in cover for gate (ctl)
│   ├── title-desk/                 title-mode desk and deliver verdicts
│   └── title-escrow/               title-mode spender escrow
├── docs/
│   ├── GATES.md                    recorded gate results
│   ├── ECONOMICS.md                buyer economics and worked examples
│   ├── market.md                   market fit, competitors, counter-evidence, first users
│   ├── market-evidence.json        dated collateral appendix (flags, reserve visibility, missing coverage)
│   ├── pilot.md                    first-customer story, reserve-provider decision sheet, issuer assessments
│   ├── integration.md              restricted-collateral integration guide and version compatibility
│   ├── reference-architecture.md   reusable restricted-collateral arrangement and direct-collateral controls
│   ├── conformance.md              proposed restricted-collateral conformance suite (no SEP status)
│   ├── issuer-integration.md       issuer controller lifecycle, integration checklist and assessments
│   ├── judges.md                   two-minute check for a judge
│   ├── submission.md               draft hackathon submission text
│   ├── local-demo.md               local demo rehearsal runbook
│   ├── video-script.md             demo video shot list (planning only)
│   └── testnet/
│       ├── gate-a.md               gate (a) testnet run
│       ├── gate-f.md               gate (f) testnet run
│       ├── gate-ctl.md             issuer-controller testnet run with cover-standin
│       └── runbook-dec26.md        testnet runbook: the older pool, and what a new pool needs
├── gates/                          integration tests against Blend's pinned wasm
│   ├── src/attacks.rs              52 attack and regression tests
│   ├── src/audit.rs                7 Priority 4 matched-control tests
│   ├── src/controller.rs           4 issuer-controller tests with the real cover
│   ├── src/covered.rs              59 covered-loan happy-path and regression tests
│   ├── src/dealer.rs               29 dealer-exit tests
│   ├── src/gate_b.rs (1), gate_cd.rs (9), gate_e.rs (1)
│   ├── src/governor_attacks.rs     25 governor policy attack tests
│   ├── src/invariants.rs           8 covered-loan invariant tests (4 property-based, 4 deterministic)
│   ├── src/pool_status.rs          20 on-ice/frozen and auction boundary tests
│   ├── src/quotes.rs               17 reserve-quote tests
│   ├── src/valuation.rs            32 valuation-guard tests
│   ├── src/lib.rs, fixture.rs, blend.rs
│   └── testdata/covered_escrow.wasm  built escrow wasm loaded by fixture.rs
├── keeper/                         TypeScript keeper with local integration and long-redemption scripts
└── scripts/testnet/                gate_a.sh, gate_f.sh, gate_ctl.sh with saved env and txs
```

## What is mocked

- **The issuer.** GATED, TGATE and TPROBE are Stellar test assets whose issuer flags (auth required, revocable, clawback) we set and whose issuer keys we hold (`GDQQYR2...` for TGATE, `GC4GH7O...` for TPROBE). Authorization, minting and clawback are controlled by us, not by a real fund administrator.
- **The price oracle.** Tests use Blend's mock oracle (`blend-wasm/oracle_mock.wasm`, hash `66c0b87b...`). Tests set the price to values including 1.00, 0.99, 0.90 and 0.85. On testnet our oracle contract `CDXAJLAR...` runs the same mock wasm and prices both assets at 1.00, refreshed on every run because Blend rejects prices older than 24 hours.
- **Liquidity providers and bidders.** The USDC lender, backstop depositor and liquidation fillers are test accounts we create and fund with minted test tokens: `whale` in the local fixture (100,000 USDC supplied to the pool, 50,000 LP shares deposited to the backstop) and `tidelock-whale` on testnet. Buyers, borrowers, liquidators and outsiders in the tests are generated or throwaway keypairs we control.
- **Auth in local tests.** Local tests use the Soroban test environment. Most `settle`, `repay`, `request_redeem` and `pool_orphans` tests check auth by mocking only the caller's own signature for that call; setup and many other calls use `mock_all_auths()`. `complete_redeem` is permissionless and tested with no auth entries. The escrow authorizes the pool's token pulls itself with `authorize_as_current_contract`. Blend itself is not mocked: the tests load Blend v2's unmodified wasm pinned in `blend-wasm/` (hashes in `blend-wasm/SHA256SUMS`).
- **Testnet assets and accounts.** All assets are testnet tokens with no value. Blend's test issuer provides USDC and BLND; the backstop was funded through Blend's faucet as described under known limits. Gate (f) uses throwaway classic accounts (`tidelock-u1`, `tidelock-u2`, `tidelock-u3`, `tidelock-u5`, `tidelock-bok`, `tidelock-blim`, `tidelock-bnone`) and adds a flat 4,096 write bytes and 1,000,000 stroops of resource fee to every `deliver` transaction because simulation under-counts write bytes for failed deliveries (`docs/testnet/gate-f.md`, finding 1).
- **Issuer integration and artifacts.** We demonstrate an issuer-controlled test asset and publish [integration assessments](docs/pilot.md) for WisdomTree and Spiko; no regulated issuer integration, approval or partnership exists, and no real issuer, buyer or lender has joined. The deployed testnet NOTE is the earlier `7ced86fc` build, and the historical title-escrow artifact `c4e8da4c` differs from the current fixture `5d5b2b23`; see the version table above and [docs/integration.md](docs/integration.md#3-version-and-artifact-compatibility). AI agents ran two automated reviews on 19 December 2026. No outside security audit and no human audit have been done.

## License

Perihelion's own code is licensed under the Apache License 2.0; see [LICENSE](LICENSE). Third-party files keep their own licenses, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Five files in `blend-wasm/` (`backstop.wasm`, `pool.wasm`, `pool_factory.wasm`, `emitter.wasm`, `oracle_mock.wasm`) match Blend's `blend-capital/blend-utils` artifacts at commit `b05242df30b6b6caf9d317646f754541824a5a8b` and are MIT licensed; the MIT text is in [blend-wasm/LICENSE-BLEND](blend-wasm/LICENSE-BLEND), matching Blend's [blend-contracts-v2 license](https://github.com/blend-capital/blend-contracts-v2/blob/main/LICENSE). `blend-wasm/comet.wasm` is byte for byte the [CometDEX/comet-contracts-v1](https://github.com/CometDEX/comet-contracts-v1/tree/ef4cbfad0a35202ad267c14d163d2f362995a8d3) v1.0.0 release binary (tag `v1.0.0_contracts_v1.0.0.wasm`) and CometDEX's [LICENSE](https://github.com/CometDEX/comet-contracts-v1/blob/ef4cbfad0a35202ad267c14d163d2f362995a8d3/LICENSE) is AGPL-3.0; that license's section 6 conditions conveying the compiled copy on also conveying its Corresponding Source. Blend's MIT repository also ships a compiled `comet.wasm` with a different hash. Which source revision and license terms apply to Blend's copy, and whether the AGPL source build reproduces the release binary, could not be confirmed; [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) gives the source, license and hash details. Perihelion's own contracts under `contracts/` do not contain Comet code. The web fonts are SIL Open Font License 1.1; their notices are in [web/public/assets/font-licenses.txt](web/public/assets/font-licenses.txt), and the pinned hashes are in `blend-wasm/SHA256SUMS`.
