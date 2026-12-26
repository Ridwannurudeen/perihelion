# Perihelion

Perihelion is for USDC loans against tokenized fund shares that the issuer can freeze or take back. **Before each loan opens, a dealer who wants the shares locks at least as much USDC as is lent, so the lender can still be paid when the shares are frozen or gone.**

We call that dealer the buyer: if the loan is not repaid, it can take the shares at a discount. Once a loan is due or in liquidation, anyone can close it from that cash. The lender is a pool on Blend, a lending protocol on Stellar. Blend's code is unchanged, and the shares never enter the pool.

**Try it on public testnet: four presses, no wallet, about a minute.** In [the app](https://perihelion.gudman.xyz/app) press "Start with a free test account", "Borrow 800.00 test dollars", "Freeze the shares" and "Let the locked cash pay". The lenders are paid while the shares are still frozen. [The same freeze stops an ordinary loan](https://perihelion.gudman.xyz/try).

**It is also on record.** The issuer [froze](https://stellar.expert/explorer/testnet/tx/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50) one loan's shares, and a separate test account [closed the loan](https://stellar.expert/explorer/testnet/tx/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c) with nothing but cash [locked before it began](https://stellar.expert/explorer/testnet/tx/e1c6b4d7703af546c60276b1fa0bf0339d653bda0b04e8ededda070f3128f45f). The issuer [took back](https://stellar.expert/explorer/testnet/tx/c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de) another loan's shares, and that loan [closed too](https://stellar.expert/explorer/testnet/tx/34524292801347c79ae0b83e8fab918c8a515e7862699dd60bd3c45eb13916c7), at its buyer's loss.

<img src="docs/images/frozen-loan.png" width="680" alt="A practice loan in the app after a freeze: the 1,000 shares cannot be sold, the 1,000 test dollars locked before the loan can still pay, and the lenders are owed 800 test dollars">

*A loan in the app after a freeze, pictured in a local run without the network. In the live app each of these steps is a real testnet transaction.*

[Site](https://perihelion.gudman.xyz) · [One screen for judges](docs/judges.md) · [Run the checks](#how-to-run-the-checks) · [Limits](#limits)

## What you can do in the app

All test money. Our program plays whoever is missing, and My positions links every step's transaction.

| Do it yourself | Also recorded on testnet |
|---|---|
| [Borrow](https://perihelion.gudman.xyz/app?tab=borrow) an amount you choose, repay, and get your shares back | [Repaid](https://stellar.expert/explorer/testnet/tx/35543ebeb7de8aae07927c1061267f68affab07113a8234a322c96575d63b195) |
| [Back a loan](https://perihelion.gudman.xyz/app?tab=back) as the buyer: lock cash for a person or for our program, cancel before it opens, or earn the fee and collect | [Paid buyer](https://stellar.expert/explorer/testnet/tx/167a95421cda2647c0f01ef9c0d65f5cd306db77ab3b37bba129e89f9f887a0e) |
| [Play the issuer](https://perihelion.gudman.xyz/app?tab=issuer): freeze a loan's shares, lift the freeze or take them back | The frozen and the taken-back loan above |
| [Lower or stop the price](https://perihelion.gudman.xyz/app?tab=drill) of your test loan, try Blend's own auction, and close the loan anyway | [Closed during an auction](https://stellar.expert/explorer/testnet/tx/81f5155f28f6304f2a60c4ca096ddc53a60d3c63234bb94cd1b1eeda85cfa443) |
| [Close a stranger's loan](https://perihelion.gudman.xyz/app?tab=back) once it is due, at no cost | Closed by a separate account, above |
| [Lend](https://perihelion.gudman.xyz/app?tab=lend) to the pool and take the money out | |

Two things are [recorded](docs/testnet/covered-market.md) only: bidding in an auction, and exchanging a won receipt for shares, which takes about a day. One late bid left 1.1254004 USDC of debt on Blend's backstop, the pool's safety fund; we repaid it.

The app's [practice markets](docs/reference.md#the-practice-markets) put three small demo contracts around the same product contracts. All of it runs on our own deployment of Blend v2, not Blend's official one.

## What the tests show

These are local tests. The 307-test suite runs against Blend's own contract files.

| What we claim | Contract function | Test that shows it |
|---|---|---|
| Frozen: an unrelated account closes our loan, and the buyer's cash repays the whole debt | [`settle`](contracts/covered-escrow/src/lib.rs#L678) | [`experiment_a_frozen_escrow_settlement_and_recovery`](gates/src/audit.rs#L451) |
| Taken back: once due, an unrelated account closes the loan from the buyer's cash, and another borrower's open loan is untouched | [`settle`](contracts/covered-escrow/src/lib.rs#L678) | [`stranger_closes_taken_back_loan_when_due_and_other_open_loan_is_untouched`](gates/src/attacks.rs#L3944) |
| Frozen: the same call fails on our comparison loan, which has the same cash locked but puts the shares themselves inside Blend | [`settle`](contracts/loan-escrow/src/lib.rs#L190) in `loan-escrow` | [`experiment_a_frozen_escrow_settlement_and_recovery`](gates/src/audit.rs#L451) |
| A liquidator without the issuer's approval never gets the shares | [`check_transfer`](contracts/note/src/lib.rs#L171) in `note` | [`outsider_fill_cannot_take_note_or_gated`](gates/src/attacks.rs#L230) |

The comparison loan's call fails because it also takes the shares out; [repaying alone clears its debt, even in a freeze](SECURITY.md#raw-shares-with-the-same-cash). The lasting difference is where the shares sit. There, the issuer must approve the pool, and a take-back can fall on another borrower. Here, neither happens.

More: [every rule with its tests](SECURITY.md#invariants-and-the-tests-that-pin-them), and [random sequences of calls](gates/src/invariants.rs) over two or three loans that check the balances after each step.

## Who needs it, and how it differs

**On 22 December 2026 we scanned every holder of two tokenized funds on Stellar mainnet. On 592 of the 594 approved accounts that hold WisdomTree's WTGX, the account's own key can approve a loan. On the 1,019 that hold Franklin Templeton's BENJI, none can** ([result](scripts/market/holder-scan-2026-12-22.json), [script](scripts/market/holder_scan.py)). So WTGX is our [first target](docs/pilot.md). Its issuer must still approve each loan, and has not joined.

In October 2026 only $4.2 million of $3.56 billion in real-world assets on Stellar, about 0.1%, was lending collateral ([RedStone](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/)).

**Why would a buyer lock cash?** The buyer is a dealer willing to own the shares. It needs the issuer's approval to receive them, not to lock the cash. It could be the issuer's own dealer.

- **What it earns.** In our example it locks 860 USDC behind an 850 USDC loan for 30 days and is paid 4.24 at the start. If the loan is not repaid, it can also collect 1,000 shares for about 850 USDC, unless outside bidders took some.
- **When it should not.** For the fee alone. Lending the same cash at 5%, our example rate, earns only 0.71 USDC less, and one take-back costs about 200 such fees. A dealer that does not want the shares should [simply lend](docs/pilot.md#2-reserve-provider-decision-sheet).
- **Who would borrow first.** A company that holds WTGX and needs USDC after the fund's cut-off, 3:30 p.m. in New York, when the fund's dealer has paused trading, the position is too large for it, or the company does not want to sell. We have [not yet confirmed](docs/pilot.md#1-a-wtgx-treasury-after-the-daily-cut-off) with a holder how often that happens.

**Locking a buyer's cash for one loan is not our idea. What happens to it after a freeze or a take-back is the difference.** In a search on 25 December 2026 that was not exhaustive, we found no other project on any chain where cash that a buyer locked for one loan before it opened still goes to the lender after the fund company freezes the pledged shares or takes them back; in the closest ones we read that lock a buyer's cash ahead, such a freeze stops the payment and a take-back is the lender's loss or is not handled. That covers on-chain projects; in ordinary finance, a cash-backed guarantee has long done this.

[Stayput](https://github.com/Hilda26/stayput) is the closest: its buyer pays only for shares the borrower's account can still hand over, so a freeze makes its lender wait and a take-back can cost its lender money. Ours pays the lender from the locked cash in both cases, once the loan is due or in liquidation, and it is our buyer who waits or loses. [Outro, Standby, Covenant and others](docs/market.md#how-it-differs) are compared in the market document.

On Blend, three things come together: the code is unchanged, the issuer never approves the pool, and a take-back spares the other loans. The same search found [no other Blend market that does all three](docs/market.md#4-competitors-and-prior-art). The price is capital: at least one USDC stays locked for every USDC borrowed.

## The contracts

Four contracts are the product. The [optional parts](docs/reference.md#contracts) are separate.

- [`covered-escrow`](contracts/covered-escrow/src/lib.rs) holds one loan: the buyer's USDC, the shares and the Blend debt.
- [`cover`](contracts/cover/src/lib.rs) creates the escrows and issues NOTE, a receipt for the shares in them.
- [`note`](contracts/note/src/lib.rs) is that receipt. Blend takes it as collateral, never the shares.
- [`pool-governor`](contracts/pool-governor/src/lib.rs) is the pool's admin. Its owner cannot push a live loan into liquidation through settings.

### A short tour of `covered-escrow`

[`open`](contracts/covered-escrow/src/lib.rs#L454) needs the borrower's and the buyer's signatures for the exact amounts, and refuses a loan larger than the locked cash. It then takes the shares, posts NOTE to Blend and sends the USDC to the borrower.

[`settle`](contracts/covered-escrow/src/lib.rs#L678) closes the loan from the buyer's cash:

1. **The normal way.** The whole Blend debt is repaid. The buyer pays up to its share, which is all its cash if no bidder took collateral. The caller adds what is missing, up to a limit it signed.
2. **After a late partial liquidation.** If the debt left is more than the buyer's share, the `cover` contract takes the rest of the collateral, the buyer pays at most its share and Blend's backstop takes the remaining debt.

Both must leave nothing in Blend. Neither needs the shares to move, so a freeze cannot stop them. The buyer collects later with [`claim`](contracts/covered-escrow/src/lib.rs#L844).

## How to run the checks

**Our public records.** With only Node 24, on Windows, Mac or Linux, in about two minutes:

```bash
cd keeper
npm run check:public
```

It compares the testnet records in this repository with Stellar: amounts, parties, steps and times. Each claim gets one line with a link to its transaction: `PASS`, `FAIL`, `OPEN` for what is not finished, or `COULD NOT CHECK` when the network gives no answer.

**The contracts.** Use Linux or WSL Ubuntu with Git, Make, a C compiler, Python 3 and rustup. Only `make verify` also needs [Stellar CLI 30.0.1](https://github.com/stellar/stellar-cli/releases/tag/v30.0.1).

```bash
export CARGO_TARGET_DIR="$HOME/perihelion-target"
cargo test -p gates experiment_a_frozen_escrow_settlement_and_recovery   # both frozen loans
make verify   # Blend's files and our builds match their recorded hashes
make test     # every contract and gate test
```

**The web app.** With Node 24:

```bash
cd web
npm ci
npm run dev   # then open http://localhost:5173
```

Its buttons send real testnet transactions, like the live site's.

[All commands](docs/reference.md#commands).

## Limits

- Testnet only, with test assets and a mock price. The recorded loans used our own accounts. No real issuer, buyer or lender has joined.
- In the app either side of a loan may give the issuer's order on it; a real issuer decides alone. A drill moves the price for one loan only; a real fall hits everyone. Our setup accounts [can still sign](docs/reference.md#the-practice-markets).
- No outside or human audit. AI agents reviewed the code on 19 December 2026, and it has changed since. [Not production-ready](SECURITY.md).
- The issuer must approve our `cover` contract once, each loan's escrow, and anyone receiving shares.
- A freeze does not close a loan. The borrower can close it at any time. Others can once it is due, in a live auction or free of debt, perhaps adding cash.
- If Blend pauses new borrowing in the pool (its "on ice" and "frozen" states), a loan in a live auction normally cannot close for about 25 minutes (300 ledgers). Whoever queues half of the backstop for withdrawal, or empties it, can cause this.
- If the shares are taken back, the buyer loses the cash that closed the loan. Liquidators can lose too.
- Lenders are not fully protected. A late auction fill can cost Blend's backstop the whole loan. A stranger with USDC, or NOTE from a liquidation, can default on purpose, empty the backstop, which cannot be refilled, and take part of the lenders' money. New loans then stop; open covered loans still close. Our keeper, a bot that closed one public loan after its due time, does not prevent this. [Details and tests](SECURITY.md#operational-and-issuer-limits).
- No guaranteed price, return or share delivery, and no production price guard. The market cannot use USDC in existing Blend pools.
- Paying the buyer a fee needs a separate contract, `reserve-quote`, and an issuer that uses our `issuer-controller`. We set the rate in our [recorded runs](docs/market.md).

## Read more

- [Market](docs/market.md) and [first customer](docs/pilot.md)
- [What the buyer pays and gets](docs/ECONOMICS.md)
- [Integration guide](docs/integration.md) and [guide for issuers](docs/issuer-integration.md)
- [Reference](docs/reference.md)

## License

Our code: [Apache License 2.0](LICENSE). Third-party files keep [their own licenses](THIRD_PARTY_NOTICES.md).
