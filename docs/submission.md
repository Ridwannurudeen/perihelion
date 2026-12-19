**DRAFT — not submitted, owner approval required**

# Tidelock

**Pitch:** lenders fund USDC loans against issuer-gated real-world assets on an unmodified Blend v2 pool, without the gated asset reaching an unapproved holder.

## The problem

On a stock Blend v2 pool listing a gated asset (auth required, revocable, clawback), an outsider can take the collateral position through liquidation. In gate (b), `before_unapproved_filler_wins_and_token_stays_in_pool` (`gates/src/gate_b.rs`), an approved holder supplies 1,000 GATED and borrows 850 USDC. At price 0.90, a stranger with no authorization fills the auction, holds the GATED position and borrows 100 USDC against it. Issuer authorization blocks withdrawal, not the position.

## What we built

Built on Blend v2's pinned, unmodified wasm:

- **Cover and covered escrow:** the per-loan escrow holds the buyer's USDC reserve and the borrower's GATED, posts restricted NOTE as Blend collateral and borrows USDC for the borrower. The buyer claims GATED and leftover cash on settlement; `cancel` returns a funded reserve. `repay` and `settle` send only the Blend requests they need and burn only the NOTE withdrawn in that call. Settlement still succeeds if the issuer deauthorizes the escrow or the cover; orphans stay reserved and a later `sync_orphans` retries. A buyer that refuses the reserve transfer on `repay` cannot block repayment: the reserve stays in the escrow (`cash_held`) and `claim` pays it later (`buyer_cannot_block_repay_by_refusing_reserve`).
- **NOTE:** a restricted SEP-41 token moving only between the pool and cover-registered holders. It deploys without the minter's signature so the cover can be deployed first (`note_deploys_without_minter_auth`), and only the minter can mint or register (`contracts/note/src/lib.rs:285-310`). It rejects negative amounts (`negative_amounts_are_rejected`); the cover rejects zero and negative amounts for its mint and burn (`note_without_gated_cannot_be_minted`). It cannot be borrowed; `open` and `open_loan` reject a borrowable NOTE reserve. (The unmerged `lane/props` commit `0e6f8da` adds zero-amount rejection and amount checks before allowances inside NOTE itself; not on this branch.)
- **Shared redemption pool and two-step redemption:** orphaned NOTE (seized in a liquidation fill) enters one market-wide pool as soon as it exists; anyone may call `sync_orphans` on an `Open` or `Settled` loan, and `repay`/`settle` do it too. `request_redeem` burns the holder's NOTE and reserves pool shares; after 17,280 ledgers (about one day) anyone may call `complete_redeem`, which pays the holder the completion-time pool rate, rounded down, capped by the cover's live GATED balance and subject to `min_payout` and a non-zero payout. The delay lets an impaired open loan's orphans be synced before a rate is fixed. Borrowers and buyers stay isolated per loan; orphaned-NOTE holders share a clawback loss pro rata, whether the clawback comes from an escrow or the cover (`cover_clawback_loss_is_shared_pro_rata`).
- **Decayed-bid partial fill:** when a partially filled auction has decayed so remaining collateral is worth less than the debt, `settle` has the cover fill the rest of the auction from its own Blend position (`fill_auction`/`release_lot`). Blend moves the residual debt to the backstop, and the buyer pays only its fair share (`decayed_bid_partial_fill_settles_through_bad_debt`: buyer pays 4.2925022 USDC for 10 GATED, backstop carries 4,207,500,000 dTokens).
- **Pool governor:** the Blend admin with a locked role and no `propose_admin`; on this branch it blocks NOTE `l_factor != 0`, only allows active status 0, and cancels a NOTE reserve update queued before handover. **Hardened policy, merging** on `fix/governor-hardening` (unmerged): guards the cash asset so cash parameters can only move in the safer direction, limits listed NOTE changes, bounds `update_pool`, cancels every queued reserve update on `accept_admin` and refuses a pool where NOTE is already borrowable, and exposes `note()`/`cash()` getters that the cover checks in `open_loan`.
- **Title mode:** a desk and escrow that pull shares and, on failure, probe in the same call to return `Delivered`, `BorrowerSide`, `UnderwriterSide` or `Inconclusive`.

## Live on testnet (recorded tx only)

- **Gate (a):** pool `CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2` from Blend's official factory, status 0, backstop at 113.9% of threshold. A holder posted 1,000 TGATE and borrowed 100 USDC (`896f8693...`). This run lists TGATE directly, not through the cover.
- **Gate (f):** desk `CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ`; `deliver` txs: Delivered `9ae8a584...`, UnderwriterSide `b564e7d9...`, BorrowerSide `42628804...` and `e29aa7c6...`, issuer-as-underwriter `d5e56482...` (Delivered), retry `1f760fda...` (Inconclusive); stray escrow rejected in simulation (`docs/testnet/gate-f.md`).
- **In progress, not live yet:** the covered-market contracts (`cover`, `covered-escrow`, `note`, `pool-governor`) are not deployed on testnet and no covered-market testnet transaction is recorded. On `lane/ops` (not this branch), the NOTE reserve was queued on 2026-12-19 (tx `e553a00ec7752c82f66fcdf46af26b90916b407faadc9fa5eeed3ae30b062bec`, ledger 6332884) and unlocks at `2026-12-26T13:47:55Z`; it is not applied yet. `make demo`, `make health`, the covered-market testnet stages and the Makefile are on `lane/ops`; the web app is on `lane/web`; the issuer controller is on `lane/controller` (`gate-ctl` proved on testnet with a stand-in cover, not the real cover); the keeper is being built on `lane/controller` in `keeper/`. The covered flow is proven locally against pinned Blend wasm.

## What is novel

Gate (e), `note_is_accepted_as_blend_reserve`, shows Blend accepting NOTE: a registered holder supplies, borrows, repays and withdraws; an unregistered stranger fills a liquidation, holds the NOTE position, but withdrawal fails with `NotAllowed` and the pool balance is unchanged. A restricted receipt token between a gated asset and Blend is the core idea. Around it: a market-wide redemption pool with a 17,280-ledger completion delay so a clawback or an unsynced open loan is shared pro rata rather than first-come, settlement that does not depend on issuer authorization, and a decayed-auction path that leaves residual bad debt with Blend's backstop instead of the buyer. Title mode adds an on-chain fault verdict from an atomic pull and probe. We found no live Stellar equivalent, but did not survey exhaustively; the covered market is not live on testnet yet.

## Who it is for

Tokenized fund issuers; gated-asset holders seeking USDC liquidity; USDC buyers reserving cash for one loan; title-transfer counterparties.

## Architecture

Contracts and flow diagram: [README](../README.md#how-it-works). Loan lifecycle, shared redemption pool and two-step redemption are described there and in [docs/ECONOMICS.md](ECONOMICS.md).

## Security

Two internal reviews ran 2026-12-19. All review findings are in [SECURITY.md](../SECURITY.md) with fix commits and pinning tests. Most are fixed on this branch. Three governor findings (F9-F11) are **hardened policy, merging** on unmerged `fix/governor-hardening`; F12 (on-ice or frozen Blend pool status with a live auction blocks `repay` and `settle`, Blend issue `#1206`) is an **open** finding with a fix being built, not claimed fixed. No external audit has been done. Public calls the protocol relies on someone making (`sync_orphans`, `settle`, `complete_redeem`, stale `del_auction`) are listed in SECURITY.md with the keeper work on `lane/controller`.

## What is mocked

Issuer keys and GATED flags (we hold them), Blend's mock price oracle (also on testnet), liquidity providers, backstop, buyers, borrowers, liquidators. Local tests mostly use `mock_all_auths`; `settle`, `repay`, `request_redeem` and `pool_orphans` use real auth, and `complete_redeem` is tested with no auth entries (it is permissionless). Blend wasm is unmodified. The testnet backstop was funded through Blend's faucet against Blend's intent (`docs/testnet/gate-a.md`); testnet assets have no value.

## What is next

Merge the governor hardening policy and recheck F9-F11; land the round 6 fix for F12; apply the queued NOTE reserve after `2026-12-26T13:47:55Z` and record the covered flow on testnet; finish the keeper (`sync_orphans`, `settle`, `complete_redeem`, stale `del_auction`); ship `make demo`, `make health` and the web app; add title-mode SDEX and issuer checks; seek an external audit.
