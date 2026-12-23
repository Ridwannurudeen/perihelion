# Perihelion

On Stellar, a fund issuer can freeze its shares or take them back. A lender who took them as collateral then has nothing to sell.

**Perihelion locks a buyer's USDC before the loan opens.** If the shares are frozen or taken back, or the borrower defaults, anyone can close the loan from that cash once it is due or in liquidation. The lender is a Blend pool. The shares never enter Blend, and Blend's code is unchanged.

[Live site](https://perihelion.gudman.xyz) · [One screen for judges](docs/judges.md) · [Submission](docs/submission.md)

## What works today

In local tests, the issuer froze the shares and the loan still closed. The 264 tests run against Blend's own contract files.

| What we claim | Test that shows it |
|---|---|
| Frozen shares do not stop the loan from closing | `settle_succeeds_with_escrow_deauthorized` |
| With the raw shares inside Blend instead, the same freeze stops a third party from closing the loan | `experiment_a_frozen_escrow_settlement_and_recovery` |
| Shares taken back: the loan closes, and other loans are untouched | `clawback_on_one_loan_is_isolated` |
| The buyer cannot take the cash back once the loan is open | `buyer_can_cancel_funded_escrow` |
| A liquidator without the issuer's approval never gets the shares | `outsider_fill_cannot_take_note_or_gated` |

The market itself is live on public Stellar testnet since 23 December 2026: [addresses and setup transactions](docs/testnet/covered-market.md). No covered loan has run on it yet.

## The contracts

Four contracts are the product: [`cover`](contracts/cover/src/lib.rs), [`covered-escrow`](contracts/covered-escrow/src/lib.rs), [`note`](contracts/note/src/lib.rs) and [`pool-governor`](contracts/pool-governor/src/lib.rs). Start with `covered-escrow`: `open` takes the shares and borrows, `settle` closes the loan from the buyer's cash. Everything else is optional, a test aid or an experiment, and is listed below.

- **`covered-escrow`** holds one loan: the buyer's USDC, the borrower's shares and the Blend debt.
- **`cover`** creates the escrows and issues NOTE, a receipt for shares held in an escrow.
- **`note`** is that receipt. Blend takes it as collateral. It moves only between the pool and registered holders.
- **`pool-governor`** is the pool's admin. Its owner cannot use the settings to push a live loan into liquidation, and cannot hand the role on.

Optional: `issuer-controller` approves each new escrow for the issuer, and `title-desk` with `title-escrow` shows which side failed a share delivery. Test aids: `loan-escrow` and `cover-standin`. Experiments, tested locally only: `reserve-quote`, `dealer-exit`, `dealer-holder` and `valuation-guard`.

### A short tour of `covered-escrow`

`open` needs both signatures, the borrower's and the buyer's, for the exact amounts. It refuses a loan larger than the locked cash. It then moves the shares into the escrow, posts NOTE to Blend and sends the borrowed USDC to the borrower, all in one transaction.

`settle` has two ways out:

1. **The normal way.** The buyer's cash repays the whole Blend debt. If interest has pushed the debt above that cash, the caller adds the difference, up to a limit the caller signed.
2. **After a late partial liquidation.** Someone has bought part of the collateral in an auction at least 200 ledgers old, and the debt left is more than the buyer's fair share. The cover buys the rest of the auction, the buyer pays only for the shares that are left, and Blend moves the remaining debt to its backstop.

Both end with the same check: the loan counts as settled only if nothing is left in Blend. Neither needs the shares to move, which is why a freeze cannot stop them. The buyer collects shares and unused cash later with `claim`.

**Why the price feed needs 14 decimals.** Repeated liquidations can leave a crumb of NOTE, one ten-millionth of a share. With 7 decimals Blend values it at zero and refuses a new auction, so the buyer's cash can stay stuck until the loan is due. With 14 decimals the auction starts and the loan closes. `cover` refuses a coarser feed. Tests: `coarse_oracle_dust_lock_still_present_on_escrow_directly` and `fourteen_decimal_oracle_lets_dust_auction_restart_and_settle`.

## How to run the checks

Use Linux or WSL Ubuntu with Rust 1.99.1, the `wasm32v1-none` target and Stellar CLI 30.0.1.

```bash
export CARGO_TARGET_DIR="$HOME/perihelion-target"
cargo test -p gates settle_succeeds_with_escrow_deauthorized   # the frozen loan
make verify   # Blend's files and our builds match their recorded hashes
make test     # every contract and gate test
```

The first build downloads its dependencies and takes longest. The [reference](docs/reference.md#commands) covers the local demo, the web app, the keeper and the testnet scripts.

## Limits

- Everything on testnet uses test assets, a mock price and our own accounts. No real issuer, buyer or lender has joined.
- No outside audit has been done. AI agents reviewed the code twice; [SECURITY.md](SECURITY.md) has the findings and who can do what.
- A loan closes when it is due or in liquidation, not at the moment of the freeze.
- If the shares are taken back, the buyer loses the cash that closed the loan.
- A late auction fill can leave a loss with Blend's backstop.
- The version that pays the buyer a fee is a separate contract, `reserve-quote`, tested locally so far.

## Read more

- [Market](docs/market.md) and [first customer](docs/pilot.md)
- [What the buyer pays and gets](docs/ECONOMICS.md)
- [Integration guide](docs/integration.md) and [guide for issuers](docs/issuer-integration.md)
- [Reference](docs/reference.md): every contract, each loan step, all commands, the file layout and what is mocked

## License

Perihelion's own code is under the [Apache License 2.0](LICENSE). Blend's contract files, CometDEX's `comet.wasm` (AGPL-3.0) and the web fonts keep their own licenses, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
