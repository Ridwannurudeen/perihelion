**DRAFT — not submitted, owner approval required**

# Tidelock

**Pitch:** lenders fund USDC loans against issuer-gated real-world assets on an unmodified Blend v2 pool, without the gated asset reaching an unapproved holder.

## The problem

On a stock Blend v2 pool listing a gated asset (auth required, revocable, clawback), an outsider can take the collateral position through liquidation. In gate (b), `before_unapproved_filler_wins_and_token_stays_in_pool` (`gates/src/gate_b.rs`), an approved holder supplies 1,000 GATED and borrows 850 USDC. At price 0.90, a stranger with no authorization fills the auction, holds the GATED position and borrows 100 USDC against it. Issuer authorization blocks withdrawal, not the position.

## What we built

Built on Blend v2's pinned, unmodified wasm:

- **Cover and covered escrow:** the per-loan escrow holds the buyer's USDC reserve and the borrower's GATED, posts restricted NOTE as Blend collateral and borrows USDC for the borrower. The buyer claims GATED on settlement; `cancel` returns a funded reserve.
- **NOTE:** a restricted SEP-41 token moving only between the pool and cover-registered holders. It cannot be borrowed; `open` and `open_loan` reject a borrowable NOTE reserve.
- **Shared redemption pool:** liquidation-seized NOTE stays in the pool until the issuer authorizes the filler and the cover registers it. Redeem pays pro rata from one shared pool; borrowers and buyers stay isolated.
- **Pool governor:** the Blend admin with restricted calls and no `propose_admin`.
- **Title mode:** a desk and escrow that pull shares and, on failure, probe in the same call to return `Delivered`, `BorrowerSide`, `UnderwriterSide` or `Inconclusive`.

## Live on testnet (recorded tx only)

- **Gate (a):** pool `CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2` from Blend's official factory, status 0, backstop at 113.9% of threshold. A holder posted 1,000 TGATE and borrowed 100 USDC (`896f8693...`). This run lists TGATE directly, not through the cover.
- **Gate (f):** desk `CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ`; `deliver` txs: Delivered `9ae8a584...`, UnderwriterSide `b564e7d9...`, BorrowerSide `42628804...` and `e29aa7c6...`, issuer-as-underwriter `d5e56482...` (Delivered), retry `1f760fda...` (Inconclusive); stray escrow rejected in simulation (`docs/testnet/gate-f.md`).
- **Pending:** testnet NOTE reserve, cover, escrow and governor are not in recorded evidence; the covered flow is proven locally against pinned Blend wasm. `make demo` and the web app are on other lanes, not this branch.

## What is novel

Gate (e), `note_is_accepted_as_blend_reserve`, shows Blend accepting NOTE: a registered holder supplies, borrows, repays and withdraws; an unregistered stranger fills a liquidation, holds the NOTE position, but withdrawal fails with `NotAllowed` and the pool balance is unchanged. A restricted receipt token between a gated asset and Blend is the core idea. Title mode adds an on-chain fault verdict from an atomic pull and probe. We found no live Stellar equivalent, but did not survey exhaustively; the covered market is not live on testnet yet.

## Who it is for

Tokenized fund issuers; gated-asset holders seeking USDC liquidity; USDC buyers reserving cash for one loan; title-transfer counterparties.

## Architecture

Contracts and flow diagram: [README](../README.md#how-it-works).

## Security

Two internal reviews ran 2026-12-19; findings and pending work are in [SECURITY.md](../SECURITY.md). No external audit.

## What is mocked

Issuer keys and GATED flags (we hold them), Blend's mock price oracle (also on testnet), liquidity providers, backstop, buyers, borrowers, liquidators. Local tests mostly use `mock_all_auths`; `settle` and `repay` use real auth. Blend wasm is unmodified. The testnet backstop was funded through Blend's faucet against Blend's intent (`docs/testnet/gate-a.md`); testnet assets have no value.

## What is next

Land rounds 5a, 5b, 6 (open-loan pooling, pro-rata cover clawback pricing, settlement independent of GATED auth, governor reserve-field hardening, pool-status exit path); deploy NOTE reserve, cover and governor on testnet; ship `make demo` and the web app; add title-mode SDEX and issuer checks; seek an external audit.
