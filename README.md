# Perihelion

On Stellar, a fund issuer can freeze its shares or take them back. A lender who took them as collateral then has nothing to sell.

**Perihelion locks a buyer's USDC before the loan opens.** If the shares are frozen or taken back, or the borrower defaults, anyone can close the loan from that cash once it is due or in liquidation. The lender is a Blend pool. The shares never enter Blend, and Blend's code is unchanged.

[Site](https://perihelion.gudman.xyz) (data from our older pool) · [One screen for judges](docs/judges.md) · [Submission](docs/submission.md)

## What works today

These are local tests. The 374-test suite runs against Blend's own contract files.

| What we claim | Test that shows it |
|---|---|
| Frozen: an unrelated account closes our loan, and the buyer's cash repays the whole debt | `experiment_a_frozen_escrow_settlement_and_recovery` |
| Frozen: the same call fails on our comparison loan, which has the same cash locked but raw shares inside Blend | the same test |
| Shares taken back: once due, an unrelated account closes the loan from the buyer's cash; another open loan is untouched | `stranger_closes_taken_back_loan_when_due_and_other_open_loan_is_untouched` |
| The buyer can cancel before the loan opens, but not after | `buyer_can_cancel_funded_escrow` |
| A liquidator without the issuer's approval never gets the shares | `outsider_fill_cannot_take_note_or_gated` |

The market is live on public Stellar testnet since 23 December 2026: [addresses and setup transactions](docs/testnet/covered-market.md). No covered loan has run yet.

To be fair to the comparison loan: its call failed because it also takes the shares out. [Repaying alone clears its debt, even in a freeze](SECURITY.md#raw-shares-with-the-same-cash). The bigger difference is who holds the shares. There the pool does, so the issuer must approve the pool, and a take-back can hit any borrower in it.

## Who needs it, and what is new

In October 2026 RedStone counted $3.56 billion of real-world assets on Stellar. Only $4.2 million, about 0.1%, was lending collateral ([source](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/)).

The holder wants USDC without selling. **The buyer, a dealer allowed to hold the shares, wants a discount.** In our example it locks 860 USDC behind an 850 USDC loan for 30 days and is paid 4.24. If the loan is not repaid, it can collect 1,000 shares for about 850 USDC, unless outside bidders took some.

Locking cash first is old; Stayput does it on its own contracts. **New here: it works on unchanged Blend, the issuer never approves the pool, and a take-back spares other borrowers.** The price is capital: at least one USDC stays locked for every USDC borrowed. Our search, not exhaustive, found [no other Blend market that does this](docs/market.md#4-competitors-and-prior-art).

## The contracts

Four contracts are the product. The [optional parts](docs/reference.md#contracts) are separate.

- [`covered-escrow`](contracts/covered-escrow/src/lib.rs) holds one loan: the buyer's USDC, the shares and the Blend debt.
- [`cover`](contracts/cover/src/lib.rs) creates the escrows and issues NOTE.
- [`note`](contracts/note/src/lib.rs) is the receipt Blend takes as collateral. Only registered holders can withdraw it.
- [`pool-governor`](contracts/pool-governor/src/lib.rs) is the pool's admin. Its owner cannot push a live loan into liquidation through settings.

### A short tour of `covered-escrow`

`open` needs the borrower's and the buyer's signatures for the exact amounts, and refuses a loan larger than the locked cash. It then takes the shares, posts NOTE to Blend and sends the USDC to the borrower.

`settle` closes the loan from the buyer's cash:

1. **The normal way.** The whole Blend debt is repaid. The buyer pays up to its share: all its cash, if no bidder took collateral. The caller adds what is missing, up to a limit it signed.
2. **After a late partial liquidation.** A bidder has taken part of the collateral, and the debt left is more than the buyer's share. The cover takes the rest. The buyer pays at most its share, and Blend's backstop takes the remaining debt. The file's opening comment has the conditions.

Both must leave nothing in Blend. Neither needs the shares to move, so a freeze cannot stop them. The buyer collects later with `claim`.

## An extra option beside it

**The main risk first: the buyer can lose most of its cash if nobody calls the exit in time.** When Blend starts an auction in the pool, somebody has about 17 minutes to take the buyer's cash out. In a local test where nobody did, 805 USDC became 81. No guarantee covers that, and today no service of ours watches for it.

In a [buyer-funded loan](docs/buyer-funded.md) an approved buyer lends its own cash through a separate Blend pool, so no other lender is needed. A guarantor can add cash that pays the buyer if the issuer freezes or takes the shares. It is close to a direct loan by that buyer, which would pay the buyer more. It has run on local networks only, and the four contracts above do not use it.

## How to run the checks

Use Linux or WSL Ubuntu with Git, Make, a C compiler, Python 3 and rustup, which installs Rust 1.99.1 and the wasm target by itself. Only `make verify` also needs [Stellar CLI 30.0.1](https://github.com/stellar/stellar-cli/releases/tag/v30.0.1).

```bash
export CARGO_TARGET_DIR="$HOME/perihelion-target"
cargo test -p gates experiment_a_frozen_escrow_settlement_and_recovery   # both frozen loans
make verify   # Blend's files and our builds match their recorded hashes
make test     # every contract and gate test
```

[All commands](docs/reference.md#commands).

## Limits

- Testnet only, with test assets, a mock price and our accounts. No real issuer, buyer or lender has joined.
- No outside or human audit. AI agents reviewed the code on 19 December 2026, and it has changed since. [Not production-ready](SECURITY.md).
- The issuer must approve our cover once, each loan's escrow, and anyone receiving shares.
- A freeze does not close a loan. The borrower can close it at any time. Others can once it is due, in a live auction or free of debt, perhaps adding cash.
- If Blend's pool is on ice or frozen, a loan in a live auction normally cannot close for about 25 minutes (300 ledgers). Whoever queues half of the backstop for withdrawal, or empties it, can cause this.
- If the shares are taken back, the buyer loses the cash that closed the loan. Liquidators can lose too.
- Lenders are not fully protected. A late auction fill can cost Blend's backstop the whole loan. A stranger with USDC, or NOTE from a liquidation, can default on purpose, empty the backstop, which cannot be refilled, and take part of the lenders' money. New loans then stop; open covered loans still close. Our keeper does not prevent this. [Details and tests](SECURITY.md#operational-and-issuer-limits).
- No guaranteed price, return or share delivery, and no production price guard. The market cannot use USDC in existing Blend pools.
- Paying the buyer a fee needs a separate contract, `reserve-quote`, and an issuer that uses our `issuer-controller`. Four paid loans were opened on testnet on 24 December 2026; we claim no result from them yet.

## Read more

- [Market](docs/market.md) and [first customer](docs/pilot.md)
- [What the buyer pays and gets](docs/ECONOMICS.md)
- [Integration guide](docs/integration.md) and [guide for issuers](docs/issuer-integration.md)
- [Reference](docs/reference.md)

## License

Our code: [Apache License 2.0](LICENSE). Third-party files keep [their own licenses](THIRD_PARTY_NOTICES.md).
