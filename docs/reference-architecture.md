# Restricted-collateral reference architecture

**Status:** reference arrangement and executable evidence for Perihelion's covered loan on unmodified Blend v2. It is a proposed integration pattern, not an official Stellar standard and has no SEP status. All results cited here are local gate tests against the pinned Blend wasm in `blend-wasm/` unless marked otherwise. The covered market is not deployed on testnet yet; the NOTE reserve unlocks `2026-12-26T13:47:55Z` and the public two-loan lifecycle is pending (see [docs/integration.md](integration.md#3-version-and-artifact-compatibility) and [README.md](../README.md#known-limits)). The companion behavior-to-test guide is [docs/integration.md](integration.md), the conformance table is [docs/conformance.md](conformance.md), and the issuer-specific lifecycle is [docs/issuer-integration.md](issuer-integration.md).

## 1. The six-part arrangement

```mermaid
flowchart LR
    issuer["Issuer / GATED SAC\n(auth required, revocable, clawback)"]
    borrower["Borrower"]
    buyer["Buyer / reserve provider"]
    escrow["Dedicated loan escrow\n(covered-escrow, one per loan)"]
    cover["Cover\n(NOTE minter + shared redemption pool)"]
    note["Restricted receipt token\n(NOTE)"]
    pool["Unmodified Blend v2 pool\n(pinned pool.wasm)"]
    redeemer["Approved redeemer"]

    issuer -.->|"set_authorized cover"| cover
    issuer -.->|"set_authorized each escrow"| escrow
    issuer -.->|"set_authorized redeemer"| redeemer
    buyer -->|"reserve USDC held by this loan"| escrow
    borrower -->|"GATED deposit"| escrow
    escrow -->|"mint_for: NOTE 1:1 against GATED held"| cover
    cover -->|"NOTE minted to escrow"| note
    note -->|"supply NOTE as Blend collateral"| pool
    pool -->|"USDC loan to borrower"| borrower
    escrow -->|"sync_orphans / pool_orphans"| cover
    escrow -->|"claim: GATED excess + unused USDC"| buyer
    cover -->|"fill_auction"| pool
    cover -->|"request_redeem / complete_redeem"| redeemer
    cover -->|"pays pooled GATED after 17,280 ledgers"| redeemer
```

The arrangement has six parts:

1. **Restricted underlying asset** — a Stellar Asset Contract (SAC) asset whose issuer set auth-required, revocable and clawback flags. The local fixture creates `GATED` with those three flags (`gates/src/fixture.rs:117-121`, and again for `CoverFixture` at `gates/src/fixture.rs:543-547`).
2. **Dedicated loan escrow** — `contracts/covered-escrow`, one contract per loan, holding the buyer's USDC reserve and the borrower's GATED and owning the Blend position.
3. **Restricted receipt token** — `contracts/note`, the `NOTE` token that Blend lists as collateral instead of GATED.
4. **Funded settlement reserve** — the buyer's USDC reserve held by the loan escrow, never supplied to Blend (`contracts/covered-escrow/src/lib.rs:349-381`).
5. **Shared redemption pool** — the cover's market-wide pooled NOTE/GATED accounting (`contracts/cover/src/lib.rs:191-235`, `414-433`).
6. **Unmodified Blend market** — the pinned Blend v2 pool, backstop, factory, comet, emitter and mock oracle imported directly from `blend-wasm/` (`gates/src/blend.rs:6-21`; the contracts import the same `pool.wasm` at `contracts/cover/src/lib.rs:72`, `contracts/covered-escrow/src/lib.rs:56`, `contracts/loan-escrow/src/lib.rs:16`, `contracts/pool-governor/src/lib.rs:42`).

## 2. What each component guarantees

| Component | Guaranteed behaviour | Code citation | Local executable evidence |
|---|---|---|---|
| **Restricted underlying asset (GATED SAC)** | The issuer controls who can receive or hold GATED and can claw it back; the test fixture sets auth-required, revocable and clawback flags. Covered loans never ask Blend to hold GATED. | Issuer flags: `gates/src/fixture.rs:117-121`, `543-547`. Issuer actions are SAC calls, not Perihelion entry points. | `outsider_fill_cannot_take_note_or_gated`, `unauthorized_outsider_cannot_register_or_withdraw_note`, `experiment_c_pool_never_authorized_for_gated` (`gates/src/audit.rs`, branch `audit/contracts`; local gate tests) |
| **Dedicated loan escrow (`contracts/covered-escrow`)** | The constructor pulls `reserve` USDC from the buyer and records the loan as `Funded`. `open` is one-shot, requires `borrow <= reserve` and NOTE `l_factor == 0`, pulls GATED, calls `mint_for`, supplies NOTE and borrows USDC in one Blend `submit`. Only the borrower may `repay`; `cancel` is buyer-only while `Funded`; `claim` is buyer-only after `Settled`; `settle` is callable by the borrower at any time and by anyone after maturity or with a live auction; `sync_orphans` is permissionless on `Open`/`Settled`; `withdraw_gated` is borrower-only. | `__constructor` `contracts/covered-escrow/src/lib.rs:349-381`; `open` `386-430`; `cancel` `432-445`; `sync_orphans` `447-461`; `repay` `463-548`; `withdraw_gated` `550-580`; `settle` `582-744`; `claim` `747-777` | `second_loan_needs_its_own_reserve`, `buyer_can_cancel_funded_escrow`, `open_loan_rejects_unauthorized_cover`, `stranger_cannot_force_healthy_exit`, `repay_below_debt_fails_cleanly`, `settle_with_topup_covers_accrued_interest`, `settle_with_topup_too_low_fails_cleanly`, `open_then_borrower_repays_gets_gated_back_buyer_gets_reserve`, `open_then_settle_with_live_auction_buyer_claims_gated` |
| **Funded settlement reserve** | The reserve is held only by that loan's escrow and is never supplied to Blend. A second loan cannot draw on it. `repay` returns the full reserve or, if the buyer refuses the transfer, leaves it in the escrow and emits `cash_held` for a later `claim`. On settlement the buyer pays at most `min(reserve, reserve * kept / collateral_amount)` through the ordinary path; any shortfall is a caller top-up capped by `max_topup`. On the decayed-bid path, Blend moves the residual debt to the backstop and the buyer pays at most `min(cash, buyer_cap)`; `claim` returns the GATED above orphan backing and unused cash. | `contracts/covered-escrow/src/lib.rs:349-381`, `386-393`, `523-537`, `582-744`, `747-777` | `second_loan_needs_its_own_reserve`, `buyer_cannot_block_repay_by_refusing_reserve`, `settle_with_topup_covers_accrued_interest`, `settle_with_topup_too_low_fails_cleanly`, `decayed_bid_partial_fill_settles_through_bad_debt`, `bad_debt_settle_pulls_topup_before_filling_a_bid_above_cash`, `funded_mixed_fill_settles_and_reconciles_cash` (`gates/src/pool_status.rs`, branch `audit/contracts`; local gate tests) |
| **Restricted receipt token (`contracts/note`)** | Transfers move only between the Blend pool and a cover-registered holder (`check_transfer` rejects every other direction with `NoteError::NotAllowed`). `mint`, `register` and `unregister` require the minter's auth. Positive amounts are enforced on `transfer`, `transfer_from`, `burn`, `burn_from` and `mint`; `approve` allows zero to revoke and rejects negative. A holder or approved spender can destroy its own NOTE through `burn_from`, which loses only that holder's value; matching backing stays in the cover. NOTE is not fully SEP-41 event compliant and the immutable testnet deployment is an earlier build. | `check_transfer` `contracts/note/src/lib.rs:171-178`; `require_positive` `134-139`; `transfer`/`transfer_from` `216-232`; `burn`/`burn_from` `234-254`; `mint` `294-303`; `register`/`unregister` `305-320` | `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`), `outsider_fill_cannot_take_note_or_gated`, `unauthorized_outsider_cannot_register_or_withdraw_note`, `note_without_gated_cannot_be_minted`, `negative_amounts_are_rejected` (`contracts/note`) |
| **Cover and shared redemption pool (`contracts/cover`)** | `open_loan` checks cover authorization on GATED, that the pool admin is the configured governor, that `governor.note()`/`governor.cash()` match, and that NOTE's `l_factor` is zero; it deploys a per-loan escrow and registers it as a NOTE holder. `mint_for` only mints to a registered escrow and caps outstanding NOTE at the GATED the escrow holds. `register_redeemer` requires the holder's auth and issuer GATED authorization. `pool_orphans` accepts only a registered escrow and records the escrow's orphans and moved GATED. `request_redeem` burns NOTE immediately, forbids a second pending request, caps pending requests at `pooled_notes - pending`, and stores `ready_ledger = sequence + 17,280`. `complete_redeem` is permissionless after `ready_ledger` and pays `floor(amount * pooled_gated / pooled_notes)`, where `pooled_gated` is capped by the cover's live GATED balance, subject to `min_payout` and a nonzero payout. `cancel_redeem` is holder-only, restores the burned NOTE and releases the pending reservation without changing pool totals. | `open_loan` `contracts/cover/src/lib.rs:284-361`; `mint_for` `364-380`; `pool_orphans` `414-441`; `fill_auction` `443-492`; `register_redeemer` `506-517`; `request_redeem` `519-562`; `cancel_redeem` `564-590`; `complete_redeem` `592-629`; `available_pooled_gated` `227-235` | `open_loan_rejects_unauthorized_cover`, `open_loan_requires_governor_admin`, `open_loan_rejects_borrowable_note_reserve`, `note_without_gated_cannot_be_minted`, `open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata`, `redeem_delay_and_min_payout`, `cancel_redeem_then_request_starts_fresh_delay`, `holder_can_cancel_impaired_redemption`, `rounding_never_overpays`, `redeem_request_and_completion_emit_events` |
| **Unmodified Blend v2 market** | The pool itself is the pinned Blend v2 wasm; Perihelion does not patch lending, liquidation-auction or backstop accounting. The pool admin is the pool governor, which rejects a borrowable NOTE reserve, bounds listed-reserve changes and cannot hand the admin role away. Blend can independently enter statuses 3 (on ice) and 5 (frozen). NOTE `l_factor == 0` makes the NOTE reserve unborrowable, so `b_rate` stays one and auction lots stay bTokens equal to the escrow's collateral. | Pinned hashes `blend-wasm/SHA256SUMS`; imports `gates/src/blend.rs:6-21`; governor checks `contracts/pool-governor/src/lib.rs:79-107`, `136-211` | `note_cannot_be_borrowed`, `note_b_rate_stays_one_with_zero_l_factor`, `listed_note_l_factor_cannot_return_to_zero`, `auction_lot_matches_escrow_b_token_collateral`, `governor_rejects_borrowable_note_reserve`, `governor_cannot_transfer_admin`, `open_loan_requires_governor_admin`, `note_collateral_cut_cannot_force_liquidation` (`gates/src/governor_attacks.rs`) |

### 2.1 Security and settlement details an integrator must preserve

- **Settlement is independent of GATED authorization.** `settle` and `repay` operate through NOTE and USDC. If the escrow or cover cannot transfer GATED, the loan still reaches `Settled`; blocked orphan backing stays reserved in the escrow, explicit `sync_orphans` returns `SyncBlocked` (9), and `claim` or a later `sync_orphans` retries after authorization is restored (`contracts/covered-escrow/src/lib.rs:331-344`, `447-461`, `523-546`, `582-744`, `747-777`; tests `settle_succeeds_with_escrow_deauthorized`, `settle_succeeds_with_cover_deauthorized`, `repay_succeeds_with_cover_deauthorized`, `repay_succeeds_with_escrow_deauthorized`).
- **Deferred transfers are held, not lost.** `repay` reserves excess GATED for the borrower when delivery fails and exposes it through `withdraw_gated()`; `claim` emits `gated_held` and keeps GATED if the buyer cannot receive it, and emits `cash_held` and keeps cash if the USDC transfer fails (`contracts/covered-escrow/src/lib.rs:131-161`, `523-580`, `747-777`; tests `buyer_cannot_block_repay_by_refusing_reserve`, `revoked_buyer_cannot_block_settlement`, `partial_clawback_does_not_strand_deferred_borrower_gated`).
- **Auction and pool-status handling stays with the escrow.** On an active pool a live auction is deleted through Blend's normal path. On an on-ice or frozen pool, `clear_auction` fills a whole-bid auction from the cover up to block 200, returns `AuctionDecaying` during elapsed ledgers 201-499, and deletes a stale auction at 500+; a qualifying bad-debt cover fill reaches a zero bid from block 400 (`contracts/covered-escrow/src/lib.rs:75-77`, `267-288`, `582-744`; tests in `gates/src/pool_status.rs`).
- **Only synchronized orphan losses enter the shared rate.** Orphans enter `pooled_notes` and moved GATED enters `pooled_gated` only on a successful `pool_orphans` call. A clawback from the cover reduces the live `pooled_gated` immediately; a clawback or loss in an unsynchronized escrow enters only when that loan's orphans sync. The 17,280-ledger delay allows impaired loans to sync, but completion uses the totals already synchronized, so an independent caller can complete before other losses enter (`contracts/cover/src/lib.rs:206-235`, `414-441`, `592-629`; tests `open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata`, `cover_clawback_loss_is_shared_pro_rata`, `clawback_loss_is_shared_pro_rata`).
- **NOTE is a receipt, not a second claim on the underlying asset.** An unapproved bidder can hold a seized NOTE position and can use it as Blend collateral while `c_factor` is 0.90, but cannot withdraw NOTE from the pool or register as a redeemer without issuer authorization (`contracts/note/src/lib.rs:171-178`, `contracts/cover/src/lib.rs:506-513`; `experiment_d_matched_auction_positions_and_approval_paths`, branch `audit/contracts`; `unauthorized_outsider_cannot_register_or_withdraw_note`). `l_factor == 0` stops the NOTE reserve being borrowed out of the pool; it does not stop a holder using seized NOTE as collateral for another asset.

## 3. Direct-collateral controls: reproducing the difference

The comparison is a reproducible control, not just a claim. The direct-collateral escrow is `contracts/loan-escrow` (`__constructor` `:104-131`, `open` `:135-171`, `cancel` `:175-185`, `settle` `:190-230`, `claim` `:235-255`). It holds the buyer's USDC reserve and posts the borrower's raw GATED into the same unmodified Blend pool. Its `settle` sends Blend a repay and a `WithdrawCollateral` for the raw GATED in one `submit`; delivery to the buyer is a separate `claim`. In the covered escrow, `settle` withdraws NOTE and repays/burns it while GATED stays outside Blend and delivery can wait.

### 3.1 Matched setup

Both sides use the same terms and pinned wasm in `gates/src/audit.rs` (branch `audit/contracts`): 1,000 GATED collateral, 850 USDC borrowed, 1,000 USDC reserve, mock oracle 0.90, auction age 300 ledgers, no prior fill. The direct loan opens through `contracts/loan-escrow`; the covered loan opens through `contracts/cover` and `contracts/covered-escrow`. The helper functions are `open_direct_loan` / `run_a_direct` and `open_covered_loan` / `run_a_covered` (`gates/src/audit.rs:161-352`).

### 3.2 What to run and what the control proves

Run on branch `audit/contracts` in WSL/Linux with the target directory from `AGENTS.md`:

```bash
export CARGO_TARGET_DIR="$HOME/perihelion-target"
cargo test -p gates experiment_a_normal_settlement_matched_direct_and_covered -- --nocapture
cargo test -p gates experiment_a_frozen_escrow_settlement_and_recovery -- --nocapture
cargo test -p gates experiment_c_pool_never_authorized_for_gated -- --nocapture
cargo test -p gates experiment_d_matched_auction_positions_and_approval_paths -- --nocapture
```

| Control step | Direct collateral (`contracts/loan-escrow`) | Covered loan (`contracts/cover` + `contracts/covered-escrow`) | Test |
|---|---|---|---|
| Normal third-party settlement at age 300 | Settles; buyer recovers 149.9995728 USDC and 1,000 GATED; pool ends with 0 raw GATED | Settles; buyer recovers 149.9995728 USDC and 1,000 GATED; pool never holds raw GATED | `experiment_a_normal_settlement_matched_direct_and_covered` |
| Issuer deauthorizes the escrow on GATED before settlement | Settlement fails; loan stays `Open` with 850.0004272 USDC debt and 1,000 raw GATED still in Blend; buyer recovers 0 before recovery | Settlement succeeds to zero debt; Blend holds 0 raw GATED; revocation keeps 1,000 GATED reserved in the escrow; buyer recovers 149.9995728 USDC and holds 0 GATED | `experiment_a_frozen_escrow_settlement_and_recovery` |
| Authorization restored | Direct third-party settle and buyer claim succeed; final buyer cash 149.9995728 USDC and 1,000 GATED; escrow balances 0 | Covered buyer claim succeeds; final buyer cash 149.9995728 USDC and 1,000 GATED; escrow balances 0 | same tests |
| Blend authorization for raw GATED | Blend is authorized to hold raw GATED and holds 1,000 while the loan is open | Pool is never authorized for GATED; at checked stages `gated.admin.authorized(pool)` is false and raw GATED in the pool is 0; GATED moves borrower -> escrow -> cover -> bidder | `experiment_c_pool_never_authorized_for_gated` |
| Matched auction position at 0.90, age 300 | Bidder holds 1,000-token GATED position and 425.0002136 USDC debt; can borrow 100 USDC more; withdrawal blocked before issuer authorization; issuer authorization alone enables withdrawal and delivery of 1,000 GATED | Bidder holds 1,000-token NOTE position (10,000,000,000 bTokens) and 425.0002136 USDC debt; can borrow 100 USDC more; withdrawal fails `NoteError::NotAllowed`; registration before approval fails `CoverError::NotAuthorized`; issuer authorization then cover `register_redeemer` enables NOTE withdrawal, request, 17,280-ledger delay and completion for 1,000 GATED | `experiment_d_matched_auction_positions_and_approval_paths` |

Companion controls on the same branch: `stranger_settles_intact_direct_escrow_at_exact_maturity_and_buyer_claims_both` (`gates/src/gate_cd.rs`) checks the direct maturity boundary (`maturity - 1` second fails `NotSettleable`, exact maturity settles, repeated claim fails `NothingToClaim`); `funded_mixed_fill_settles_and_reconciles_cash` (`gates/src/pool_status.rs`) checks exact caller top-up and conservation after mixed early/late fills. The direct gate problem is `before_unapproved_filler_wins_and_token_stays_in_pool` (`gates/src/gate_b.rs`); the NOTE-reserve control is `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`).

### 3.3 Reproducing the comparison in another protocol

1. Create the restricted SAC asset with issuer flags auth-required, revocable and clawback enabled before any trustlines are authorized (`gates/src/fixture.rs:117-121`).
2. Deploy an unmodified Blend v2 pool and set the same oracle price, reserve terms, backstop and maturities on both markets. Use the same oracle markdown and auction age for both sides.
3. Build the direct control as a separate escrow that supplies raw GATED to Blend and, on settlement, repays debt and withdraws raw GATED through Blend (`contracts/loan-escrow/src/lib.rs:190-230`).
4. Build the covered side with the six parts in section 1: per-loan escrow, restricted receipt token with `l_factor == 0`, a cover whose shared redemption pool backs orphaned NOTE, and a governor that keeps NOTE unborrowable (`contracts/pool-governor/src/lib.rs:79-107`, `160-179`).
5. Deauthorize the escrow on the restricted SAC, then have an independent third party call settlement on both loans. Assert the direct loan's remaining debt and raw GATED in Blend stay non-zero, while the covered loan reaches `Settled` and zero debt and its GATED stays reserved outside Blend.
6. Restore authorization and compare final balances. Both paths should converge to the same buyer cash and GATED; the difference is whether the loan could close while authorization was removed.
7. Record whether the issuer ever authorized the pool for raw GATED. The covered flow should never require it; do not claim raw testnet TGATE deltas unless measured on the public pool.

## 4. Boundaries

- The reference arrangement is tested locally against `blend-wasm/pool.wasm` hash `a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e` (`blend-wasm/SHA256SUMS`); it is not an audited production deployment.
- The issuer must authorize the cover once and each new loan escrow once on GATED (or use the optional [issuer controller](issuer-integration.md)). The canonical testnet covered-market setup uses direct issuer approval (`scripts/testnet/gate_a.sh` on the ops lane); controller-backed operation is exercised on an isolated market locally and with a stand-in cover on testnet.
- The mock oracle is team-controlled; no production price guard exists. No contract charges a fee, and no contract guarantees an exit price, return or delivery.
- The public testnet covered market, the two-loan demonstration and redemption completion remain pending; see [docs/judges.md](judges.md) for the evidence split.
