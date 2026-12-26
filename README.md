# Perihelion

Perihelion is for USDC loans against tokenized fund shares that the issuer can freeze or take back. **Before each loan opens, a dealer who wants the shares locks at least as much USDC as is lent, so the lender can still be paid when the shares are frozen or gone.**

We call that dealer the buyer: if the loan is not repaid, it can take the shares at a discount. Once a loan is due or in liquidation, anyone can close it from that cash. The lender is a pool on Blend, a lending protocol on Stellar. Blend's code is unchanged, and the shares never enter the pool.

**It works on public testnet.** The issuer [froze](https://stellar.expert/explorer/testnet/tx/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50) one loan's shares, and a separate test account [closed the loan](https://stellar.expert/explorer/testnet/tx/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c) with nothing but cash locked before it began. The issuer [took back](https://stellar.expert/explorer/testnet/tx/c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de) another loan's shares, and that loan [closed too](https://stellar.expert/explorer/testnet/tx/34524292801347c79ae0b83e8fab918c8a515e7862699dd60bd3c45eb13916c7), at its buyer's loss.

**Try it, no wallet needed:** [borrow 800 test dollars](https://perihelion.gudman.xyz/app), or [play the issuer and try to stop a loan](https://perihelion.gudman.xyz/try).

<img src="docs/images/frozen-loan.png" width="680" alt="The borrow page after a freeze. Left: a loan of 800 test dollars against 1,000 frozen shares, with 1,000 set aside by a buyer, a button that lets the buyer's cash pay the lenders, and one to repay instead. Right: who holds what, the borrower's frozen shares, the 800 still owed to the lenders and the buyer's cash ready to pay.">

*The borrow page after a freeze, pictured in a local test run. The live page makes real testnet transactions.*

[Site](https://perihelion.gudman.xyz) · [One screen for judges](docs/judges.md) · [Run the checks](#how-to-run-the-checks) · [Limits](#limits)

## What works today

The two loans above lent 17 test USDC each. In the taken-back one the closing account paid the interest, and [a third open loan](docs/testnet/covered-market.md#loans) was untouched. Other loans were [repaid](https://stellar.expert/explorer/testnet/tx/35543ebeb7de8aae07927c1061267f68affab07113a8234a322c96575d63b195) and [liquidated](https://stellar.expert/explorer/testnet/tx/90969ab99fd51025ffd6a51d91dd43a3517c8c8eac2fceef108a7812bcf81e3d). In the liquidated one, 1.1254004 USDC of the debt fell on Blend's backstop, the pool's safety fund, and we repaid it. Four later loans of 850 test USDC each [paid their buyer a fee](docs/market.md#who-would-lock-cash-for-this).

The market has been live since 23 December 2026: [addresses, setup and every loan](docs/testnet/covered-market.md). It is our own deployment of Blend v2, not Blend's official one.

The table shows local tests. The 374-test suite runs against Blend's own contract files.

| What we claim | Contract function | Test that shows it |
|---|---|---|
| Frozen: an unrelated account closes our loan, and the buyer's cash repays the whole debt | [`settle`](contracts/covered-escrow/src/lib.rs#L678) | [`experiment_a_frozen_escrow_settlement_and_recovery`](gates/src/audit.rs#L451) |
| Taken back: once due, an unrelated account closes the loan from the buyer's cash, and another borrower's open loan is untouched | [`settle`](contracts/covered-escrow/src/lib.rs#L678) | [`stranger_closes_taken_back_loan_when_due_and_other_open_loan_is_untouched`](gates/src/attacks.rs#L3944) |
| Frozen: the same call fails on our comparison loan, which has the same cash locked but puts the shares themselves inside Blend | [`settle`](contracts/loan-escrow/src/lib.rs#L190) in `loan-escrow` | [`experiment_a_frozen_escrow_settlement_and_recovery`](gates/src/audit.rs#L451) |
| The buyer can cancel before the loan opens, but not after | [`cancel`](contracts/covered-escrow/src/lib.rs#L511) | [`buyer_can_cancel_funded_escrow`](gates/src/attacks.rs#L1789) |
| A liquidator without the issuer's approval never gets the shares | [`check_transfer`](contracts/note/src/lib.rs#L171) in `note` | [`outsider_fill_cannot_take_note_or_gated`](gates/src/attacks.rs#L230) |

The comparison loan's call fails because it also takes the shares out; [repaying alone clears its debt, even in a freeze](SECURITY.md#raw-shares-with-the-same-cash). The lasting difference is where the shares sit. There, the issuer must approve the pool, and a take-back can fall on another borrower. Here, neither happens.

More: [every rule with its tests](SECURITY.md#invariants-and-the-tests-that-pin-them), and [random sequences of calls](gates/src/invariants.rs) over two or three loans that check the balances after each step.

## Who needs it, and how it differs

**On 22 December 2026 we scanned every holder of two tokenized funds on Stellar mainnet. On 592 of the 594 approved accounts that hold WisdomTree's WTGX, the account's own key can approve a loan. On the 1,019 that hold Franklin Templeton's BENJI, none can** ([result](scripts/market/holder-scan-2026-12-22.json), [script](scripts/market/holder_scan.py)). So WTGX is our [first target](docs/pilot.md). Its issuer must still approve each loan, and has not joined.

In October 2026 only $4.2 million of $3.56 billion in real-world assets on Stellar, about 0.1%, was lending collateral ([RedStone](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/)).

**Why would a buyer lock cash?** The buyer is a dealer willing to own the shares. It needs the issuer's approval to receive them, not to lock the cash. It could be the issuer's own dealer.

- **What it earns.** In our example it locks 860 USDC behind an 850 USDC loan for 30 days and is paid 4.24 at the start. If the loan is not repaid, it can also collect 1,000 shares for about 850 USDC, unless outside bidders took some.
- **When it should not.** For the fee alone. Lending the same cash at 5%, our example rate, earns only 0.71 USDC less, and one take-back costs as much as about 200 such fees. A dealer that does not want the shares should [simply lend](docs/pilot.md#2-reserve-provider-decision-sheet).
- **Who would borrow first.** A company that holds WTGX and needs USDC after the fund's cut-off, 3:30 p.m. in New York, when the fund's dealer has paused trading, the position is too large for it, or the company does not want to sell. We have [not yet confirmed](docs/pilot.md#1-a-wtgx-treasury-after-the-daily-cut-off) with a holder how often that happens.

**Locking a buyer's cash for one loan is not our idea. What happens to it after a freeze or a take-back is the difference.** In a search on 25 December 2026 that was not exhaustive, we found no other project on any chain where cash that a buyer locked for one loan before it opened still goes to the lender after the fund company freezes the pledged shares or takes them back; in the closest ones we read that lock a buyer's cash ahead, such a freeze stops the payment and a take-back is the lender's loss or is not handled. That covers on-chain projects; in ordinary finance, a cash-backed guarantee has long done this.

[Stayput](https://github.com/Hilda26/stayput) is the closest: its buyer pays only for shares the borrower's account can still hand over, so a freeze makes its lender wait and a take-back can cost its lender money. Ours pays the lender from the locked cash in both cases, once the loan is due or in liquidation, and it is our buyer who waits or loses. [Outro, Standby, Covenant and others](docs/market.md#how-it-differs) are compared in the market document.

On Blend, three things come together: the code is unchanged, the issuer never approves the pool, and a take-back spares the other loans. The same search found [no other Blend market that does all three](docs/market.md#4-competitors-and-prior-art). The price is capital: at least one USDC stays locked for every USDC borrowed.

## The contracts

Four contracts are the product. The [optional parts](docs/reference.md#contracts) are separate.

- [`covered-escrow`](contracts/covered-escrow/src/lib.rs) holds one loan: the buyer's USDC, the shares and the Blend debt.
- [`cover`](contracts/cover/src/lib.rs) creates the escrows and issues NOTE, a receipt for the shares in them.
- [`note`](contracts/note/src/lib.rs) is that receipt. Blend takes it as collateral, never the shares. Only registered holders can withdraw it.
- [`pool-governor`](contracts/pool-governor/src/lib.rs) is the pool's admin. Its owner cannot push a live loan into liquidation through settings.

### A short tour of `covered-escrow`

[`open`](contracts/covered-escrow/src/lib.rs#L454) needs the borrower's and the buyer's signatures for the exact amounts, and refuses a loan larger than the locked cash. It then takes the shares, posts NOTE to Blend and sends the USDC to the borrower.

[`settle`](contracts/covered-escrow/src/lib.rs#L678) closes the loan from the buyer's cash:

1. **The normal way.** The whole Blend debt is repaid. The buyer pays up to its share: all its cash, if no bidder took collateral. The caller adds what is missing, up to a limit it signed.
2. **After a late partial liquidation.** A bidder has taken part of the collateral, and the debt left is more than the buyer's share. The `cover` contract takes the rest. The buyer pays at most its share, and Blend's backstop takes the remaining debt. The file's opening comment has the conditions.

Both must leave nothing in Blend. Neither needs the shares to move, so a freeze cannot stop them. The buyer collects later with [`claim`](contracts/covered-escrow/src/lib.rs#L844).

## An extra option beside it

In a [buyer-funded loan](docs/buyer-funded.md) an approved buyer lends its own cash through a separate Blend pool, so no other lender is needed. A guarantor can add cash that pays the buyer if the issuer freezes or takes the shares. A direct loan would pay that buyer more. It has run on local networks only, and the four contracts above do not use it.

**The main risk: when Blend starts an auction in that pool, somebody has about 17 minutes to take the buyer's cash out, or the buyer can lose most of it.** In a local test where nobody did, 805 USDC became 81. No guarantee covers that, and no service of ours watches for it today.

## How to run the checks

**Our public records.** You need only Node 24 and the internet, on Windows, Mac or Linux. It takes about two minutes:

```bash
cd keeper
npm run check:public
```

It installs what it needs and compares the testnet records in this repository with Stellar: the amounts, parties, steps and times, for the loans with a paid buyer too. Each claim gets one line with a link to its transaction: `PASS`, `FAIL`, `OPEN` for what is not finished, or `COULD NOT CHECK` when the network gives no answer.

**The contracts.** Use Linux or WSL Ubuntu with Git, Make, a C compiler, Python 3 and rustup, which installs Rust 1.99.1 and the wasm target by itself. Only `make verify` also needs [Stellar CLI 30.0.1](https://github.com/stellar/stellar-cli/releases/tag/v30.0.1).

```bash
export CARGO_TARGET_DIR="$HOME/perihelion-target"
cargo test -p gates experiment_a_frozen_escrow_settlement_and_recovery   # both frozen loans
make verify   # Blend's files and our builds match their recorded hashes
make test     # every contract and gate test
```

**The web app.** Use Node 24. From the repository root:

```bash
cd web
npm ci
npm run dev   # then open http://localhost:5173
```

It opens the same site, reading public testnet. `/app` and `/try` send real testnet transactions when you press their buttons.

[All commands](docs/reference.md#commands).

## Limits

- Testnet only, with test assets, a mock price and our accounts. No real issuer, buyer or lender has joined.
- No outside or human audit. AI agents reviewed the code on 19 December 2026, and it has changed since. [Not production-ready](SECURITY.md).
- The issuer must approve our `cover` contract once, each loan's escrow, and anyone receiving shares.
- A freeze does not close a loan. The borrower can close it at any time. Others can once it is due, in a live auction or free of debt, perhaps adding cash.
- If Blend pauses new borrowing in the pool (its "on ice" and "frozen" states), a loan in a live auction normally cannot close for about 25 minutes (300 ledgers). Whoever queues half of the backstop for withdrawal, or empties it, can cause this.
- If the shares are taken back, the buyer loses the cash that closed the loan. Liquidators can lose too.
- Lenders are not fully protected. A late auction fill can cost Blend's backstop the whole loan. A stranger with USDC, or NOTE from a liquidation, can default on purpose, empty the backstop, which cannot be refilled, and take part of the lenders' money. New loans then stop; open covered loans still close. Our keeper, the bot that closes loans once they are due, does not prevent this. [Details and tests](SECURITY.md#operational-and-issuer-limits).
- No guaranteed price, return or share delivery, and no production price guard. The market cannot use USDC in existing Blend pools.
- Paying the buyer a fee needs a separate contract, `reserve-quote`, and an issuer that uses our `issuer-controller`. It ran on public testnet with our own accounts and a rate we set: [results](docs/market.md).

## Read more

- [Market](docs/market.md) and [first customer](docs/pilot.md)
- [What the buyer pays and gets](docs/ECONOMICS.md)
- [Integration guide](docs/integration.md) and [guide for issuers](docs/issuer-integration.md)
- [Reference](docs/reference.md)

## License

Our code: [Apache License 2.0](LICENSE). Third-party files keep [their own licenses](THIRD_PARTY_NOTICES.md).
