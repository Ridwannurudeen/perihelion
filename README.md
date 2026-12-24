# Perihelion

On Stellar, a fund issuer can freeze its shares or take them back. A lender who took them as collateral then has nothing to sell.

**Perihelion locks a buyer's USDC before the loan opens.** If the shares are frozen or taken back, or the borrower defaults, anyone can close the loan from that cash once it is due or in liquidation. The lender is a Blend pool. The shares never enter Blend, and Blend's code is unchanged.

[Site](https://perihelion.gudman.xyz) (its data still comes from our older pool) · [One screen for judges](docs/judges.md) · [Submission](docs/submission.md)

## What works today

These are local tests. The 295-test suite runs against Blend's own contract files.

| What we claim | Test that shows it |
|---|---|
| Frozen: an unrelated account closes our loan, and the buyer's cash repays the whole debt | `experiment_a_frozen_escrow_settlement_and_recovery` |
| Frozen: the same call fails on our comparison loan, which has the raw shares inside Blend on the same terms | the same test |
| Shares taken back: the loan closes from the buyer's cash, and loans opened afterwards work normally | `clawback_on_one_loan_is_isolated` |
| The buyer can cancel before the loan opens, but not after | `buyer_can_cancel_funded_escrow` |
| A liquidator without the issuer's approval never gets the shares | `outsider_fill_cannot_take_note_or_gated` |

The market is live on public Stellar testnet since 23 December 2026: [addresses and setup transactions](docs/testnet/covered-market.md). No covered loan has run on it yet.

## The contracts

Four contracts are the product: [`cover`](contracts/cover/src/lib.rs), [`covered-escrow`](contracts/covered-escrow/src/lib.rs), [`note`](contracts/note/src/lib.rs) and [`pool-governor`](contracts/pool-governor/src/lib.rs). Start with `covered-escrow`: `open` takes the shares and borrows, `settle` closes the loan from the buyer's cash.

- **`covered-escrow`** holds one loan: the buyer's USDC, the borrower's shares and the Blend debt.
- **`cover`** creates the escrows and issues NOTE.
- **`note`** is a receipt for shares in an escrow. Blend takes it as collateral. Only the pool and registered holders can hold it.
- **`pool-governor`** is the pool's admin. Its owner cannot push a live loan into liquidation through settings.

The optional parts, test aids and local experiments are in the [reference](docs/reference.md#contracts).

### A short tour of `covered-escrow`

`open` needs the borrower's and the buyer's signatures for the exact amounts, and refuses a loan larger than the locked cash. In one transaction it takes the shares, posts NOTE to Blend and sends the USDC to the borrower.

`settle` has two ways out:

1. **The normal way.** The whole Blend debt is repaid. The buyer pays up to its share, which is all of its cash if nobody has bought any collateral. The caller adds what is missing, up to a limit it signed.
2. **After a late partial liquidation.** Someone has bought part of the collateral, the live auction is at least 200 ledgers old and covers all that is left, and the debt is more than the buyer's share. The cover takes the rest. The buyer pays at most its share, and nothing from ledger 400. Blend moves the remaining debt to its backstop.

Both must leave nothing in Blend. Neither needs the shares to move, so a freeze cannot stop them. The buyer collects shares and unused cash later with `claim`.

`cover` refuses a price feed with fewer than 14 decimals. [Why](docs/reference.md#why-the-price-feed-needs-14-decimals).

## How to run the checks

Use Linux or WSL Ubuntu with Rust 1.99.1, the `wasm32v1-none` target and Stellar CLI 30.0.1.

```bash
export CARGO_TARGET_DIR="$HOME/perihelion-target"
cargo test -p gates experiment_a_frozen_escrow_settlement_and_recovery   # frozen: ours and the comparison
make verify   # Blend's files and our builds match their recorded hashes
make test     # every contract and gate test
```

The first build takes longest. [All commands](docs/reference.md#commands).

## Limits

- Testnet only, with test assets, a mock price and our own accounts. No real issuer, buyer or lender has joined.
- No outside or human audit. AI agents reviewed the code twice on 19 December 2026, and it has changed since. Do not treat it as production-ready. See [SECURITY.md](SECURITY.md).
- The issuer must approve our cover once, each loan's escrow, and anyone who is to receive the shares.
- A freeze does not close a loan by itself. The borrower can close it at any time. Others can once it is due, in a live auction or free of debt, and may have to add cash.
- If Blend's pool is on ice or frozen, a loan in a live auction normally cannot close from ledger 201 to 499 of that auction. Whoever can queue half of Blend's backstop for withdrawal can cause this, and so can a stranger who empties it.
- If the shares are taken back, the buyer loses the cash that closed the loan. Liquidators share one redemption pool, so they can lose too.
- A late auction fill can leave a loss with Blend's backstop, up to the whole loan.
- A stranger with USDC can default on purpose in the shared pool, empty the backstop and take part of the lenders' money. Covered loans that are already open still close, but new ones stop, and Blend refuses a new deposit into the emptied backstop. Our keeper does not prevent this. [Details and tests](SECURITY.md#operational-and-issuer-limits).
- No guaranteed price, return or share delivery, and no production price guard. The market cannot use USDC in existing Blend pools.
- Paying the buyer a fee needs a separate contract, `reserve-quote`, tested locally so far, and an issuer that uses our `issuer-controller`.

## Read more

- [Market](docs/market.md) and [first customer](docs/pilot.md)
- [What the buyer pays and gets](docs/ECONOMICS.md)
- [Integration guide](docs/integration.md) and [guide for issuers](docs/issuer-integration.md)
- [Reference](docs/reference.md): contracts, loan steps, commands, file layout and what is mocked

## License

Perihelion's own code is under the [Apache License 2.0](LICENSE). Blend's contract files, CometDEX's `comet.wasm` (AGPL-3.0) and the web fonts keep their own licenses, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
