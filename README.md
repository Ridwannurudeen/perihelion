# Perihelion

**If the shares freeze, locked cash repays the lender.**

Before a loan against tokenized fund shares opens, a buyer who wants those shares at a discount locks at least as much USDC as is lent. If the fund company, the issuer, freezes the shares or takes them back, that cash can repay the lender once the loan is due. If the shares are frozen, the buyer waits for them; if they are taken back, the buyer loses the cash used. Stellar testnet, test money, our own accounts.

The borrower can close the loan from that cash at any time. Once the loan is due or in liquidation, anyone can. The lender is a pool on Blend, a lending protocol on Stellar. Blend's code is unchanged, and the shares never enter the pool. Plain Blend with the same cash locked can also be repaid in a freeze, but there the issuer must approve the pool, and a take-back can fall on another borrower ([what the tests show](#what-the-tests-show)).

**Try it on public testnet: four presses, no wallet, about a minute.** In [the app](https://perihelion.gudman.xyz/app) press "Start with a free test account", "Borrow 800.00 test dollars", "Freeze the shares" and "Let the locked cash pay". The lenders are paid while the shares are still frozen. As the borrower, you can also let the locked cash pay before the due date.

**Judges: [the whole entry on one screen](docs/judges.md).** Reading the code? Start with [the four product contracts](#the-contracts), about 2,200 lines.

| If the borrower does not pay and the issuer | Buyer pays only when it gets the shares | Buyer pays first: Perihelion |
|---|---|---|
| **freezes the shares** | The lender waits ([try it](https://perihelion.gudman.xyz/try)) | The lender is paid from the locked cash once the loan is due. The buyer waits |
| **takes the shares back** | The lender can lose | The lender is paid from the locked cash once the loan is due. The buyer loses |

**It is also on record, with separate accounts.** Our test account playing the issuer [froze](https://stellar.expert/explorer/testnet/tx/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50) one loan's shares, and another of our test accounts [closed the loan](https://stellar.expert/explorer/testnet/tx/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c) with nothing but cash [locked before it began](https://stellar.expert/explorer/testnet/tx/e1c6b4d7703af546c60276b1fa0bf0339d653bda0b04e8ededda070f3128f45f). The same test issuer [took back](https://stellar.expert/explorer/testnet/tx/c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de) another loan's shares, and that loan [closed too](https://stellar.expert/explorer/testnet/tx/34524292801347c79ae0b83e8fab918c8a515e7862699dd60bd3c45eb13916c7), at its buyer's loss. If Stellar Expert shows "not found", the same records are on Horizon, Stellar's public ledger service: [the freeze](https://horizon-testnet.stellar.org/transactions/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50) and [the closing](https://horizon-testnet.stellar.org/transactions/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c). Any other hash works in the same address.

<img src="docs/images/frozen-loan.png" width="680" alt="A practice loan in the app after a freeze: the 1,000 shares cannot be sold, the 1,000 test dollars locked before the loan can still pay, and the lenders are owed 800 test dollars">

*The app after a freeze, pictured in a local run without the network. Live, each step is a testnet transaction.*

[Watch the film, 3 minutes](https://youtu.be/N64U09xBCAU) · [Site](https://perihelion.gudman.xyz) · [Run the checks](#how-to-run-the-checks) · [Limits](#limits)

## What you can do in the app

All test money. Our program plays whoever is missing, and My positions links every step's transaction.

| Do it yourself | Also recorded on testnet |
|---|---|
| [Borrow](https://perihelion.gudman.xyz/app?tab=borrow) an amount you choose, repay, and get your shares back | [Repaid](https://stellar.expert/explorer/testnet/tx/35543ebeb7de8aae07927c1061267f68affab07113a8234a322c96575d63b195) |
| [Back a loan](https://perihelion.gudman.xyz/app?tab=back) as the buyer: lock cash for a person or for our program, cancel before it opens, or earn the fee and collect | [Paid buyer](https://stellar.expert/explorer/testnet/tx/167a95421cda2647c0f01ef9c0d65f5cd306db77ab3b37bba129e89f9f887a0e) |
| [Play the issuer](https://perihelion.gudman.xyz/app?tab=issuer): freeze a loan's shares, lift the freeze or take them back | The frozen and the taken-back loan above |
| [Lower or stop the price](https://perihelion.gudman.xyz/app?tab=drill) of your test loan, try Blend's own auction, and close the loan anyway | [Closed during an auction](https://stellar.expert/explorer/testnet/tx/81f5155f28f6304f2a60c4ca096ddc53a60d3c63234bb94cd1b1eeda85cfa443) |
| [Close a stranger's loan](https://perihelion.gudman.xyz/app?tab=back) once it is due, for only the network fee | The frozen loan above, closed by an account outside it |
| [Lend](https://perihelion.gudman.xyz/app?tab=lend) to the pool and take the money out | |

Two things are [recorded](docs/testnet/covered-market.md) only: bidding in an auction, and exchanging a won receipt for shares, which takes about a day. One late bid left 1.1254004 USDC of debt on Blend's backstop, the pool's safety fund; we repaid it.

The app's [practice markets](docs/reference.md#the-practice-markets) put three small demo contracts around the same product contracts. All of it runs on our own deployment of Blend v2, not Blend's official one.

## What the tests show

These are local tests. The 380-test suite runs against Blend's own contract files.

| What we claim | Contract function | Test that shows it |
|---|---|---|
| Frozen: an unrelated account closes our loan, and the buyer's cash repays the whole debt | [`settle`](contracts/covered-escrow/src/lib.rs#L678) | [`experiment_a_frozen_escrow_settlement_and_recovery`](gates/src/audit.rs#L451) |
| Taken back: once due, an unrelated account closes the loan from the buyer's cash, and another borrower's open loan is untouched | [`settle`](contracts/covered-escrow/src/lib.rs#L678) | [`stranger_closes_taken_back_loan_when_due_and_other_open_loan_is_untouched`](gates/src/attacks.rs#L3944) |
| The buyer can cancel before the loan opens, but not after | [`cancel`](contracts/covered-escrow/src/lib.rs#L511) | [`buyer_can_cancel_funded_escrow`](gates/src/attacks.rs#L1789) |
| Frozen: the same call fails on our comparison loan, which has the same cash locked but puts the shares themselves inside Blend | [`settle`](contracts/loan-escrow/src/lib.rs#L190) in `loan-escrow` | [`experiment_a_frozen_escrow_settlement_and_recovery`](gates/src/audit.rs#L451) |
| A liquidator without the issuer's approval never gets the shares | [`check_transfer`](contracts/note/src/lib.rs#L171) in `note` | [`outsider_fill_cannot_take_note_or_gated`](gates/src/attacks.rs#L230) |

The comparison loan's call fails because it also takes the shares out; [repaying alone works](SECURITY.md#raw-shares-with-the-same-cash). The lasting difference between these two loans is where the shares sit. There, the issuer must approve the pool, and a take-back can fall on another borrower. Here, neither happens.

More: [every rule with its tests](SECURITY.md#invariants-and-the-tests-that-pin-them), and [random sequences of calls](gates/src/invariants.rs) over two or three loans that check the balances after each step.

## Who needs it, and how it differs

The need comes at three moments: a dealer with empty inventory, a position too large to sell quickly, or a holder who does not want to sell.

**Lenders have said what stops them,** though not about us. The head of Templar, which lends on Stellar, [would need](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/) "approved liquidators" and an assured way to redeem before lending against gated fund tokens (the quote is in a picture on that page). LlamaRisk, reviewing a fund for Aave, [noted](https://governance.aave.com/t/arfc-onboard-hinc-neuberger-securitize-high-income-tokenized-fund-to-aave-horizon/25500) that the firms expected to buy in a liquidation had only indicated how much, not committed it. In Perihelion the buyer's cash is locked before the loan opens, and the buyer, not the lender, waits for the fund. [The full list, and where we fall short](docs/market.md#what-lenders-asked-for).

**We expect the need to be largest where shares are slow to cash out.** We [checked six real assets](https://perihelion.gudman.xyz/market#assets), including one that does not need us:

- **SPX**, a [bond linked to an issuer's stake in SpaceX](https://de000a4argt1.register.nyala.de/Anleihebedingungen_SpaceX_Token_ISIN_DE000A4ARGT1.pdf), is due to end on 30 January 2029, unless its issuer extends it or repays it early. RedStone valued it at $26.9 million in October 2026. On 27 December 2026 the ledger showed no way to sell it for USDC. Its token has the freeze and take-back controls our contracts are built for. SpaceX shares have a public price, but we found none for this bond, and nobody has confirmed that a contract may hold it. [Details](docs/market.md#first-customer).
- **VALTS**, launched in October 2026, is a private credit fund. It [expects to let investors cash out once a quarter, within limits](https://www.crypto-reporter.com/newsfeed/victory-park-capital-and-tradable-launch-valts-tokenizing-access-to-asset-backed-credit-132476/), and its tokens have no public secondary market. We did not find the token on the public ledger, so we have not checked that our contracts fit it.
- **WisdomTree's CRDT** offers daily liquidity and [pays redemptions two days later](https://ir.wisdomtree.com/news-events/press-releases/detail/755/wisdomtree-brings-private-credit-onchain-with-the-launch-of), so the wait is short. Its token has the freeze and take-back controls our contracts are built for. On 27 December 2026, 48 of the 49 approved accounts that hold it could sign a loan alone ([scan](scripts/market/holder-scan-crdt-2026-12-27.json)). It is tiny on Stellar: about 36,000 shares, three quarters of them in one account.

A buyer of slow shares would have to hold them, so it would want a larger discount than in our example. None of these issuers has joined, and we have asked no holder yet.

**The simplest first integration is [WisdomTree's WTGX](docs/pilot.md).** On 22 December 2026, on 592 of the 594 approved accounts that hold it, the account's own key could approve a loan; on the 1,019 that hold Franklin Templeton's BENJI, none could ([result](scripts/market/holder-scan-2026-12-22.json), [script](scripts/market/holder_scan.py)). It sells quickly, so the need there is narrow. Its issuer must still approve each loan, and has not joined.

In October 2026 only $4.2 million of $3.56 billion in real-world assets on Stellar, about 0.1%, was lending collateral ([RedStone](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/)).

**Why would a buyer lock cash?** The buyer is a dealer willing to own the shares. It needs the issuer's approval to receive them, not to lock the cash. It could be the issuer's own dealer.

- **What it earns.** In our pricing example it locks 860 USDC behind an 850 USDC loan for 30 days and is paid 4.24 at the start. If the loan is not repaid, it can also collect 1,000 shares for about 850 USDC, unless outside bidders took some. Scaled to $100,000 locked for 30 days, that fee is about $493, and a take-back would cost the buyer about $98,800 (850 of every 860 locked).
- **When it should not.** For the fee alone. Lending the same cash at 5%, our example rate, earns only 0.71 USDC less, and one take-back costs about 200 such fees. A dealer that does not want the shares should [simply lend](docs/pilot.md#2-reserve-provider-decision-sheet).
- **Who would borrow against WTGX.** A company that holds it and needs USDC after the fund's cut-off, 3:30 p.m. in New York, when the fund's dealer has paused trading, the position is too large for it, or the company does not want to sell. We have [not yet confirmed](docs/pilot.md#1-a-wtgx-treasury-after-the-daily-cut-off) with a holder how often that happens.

**Locking a buyer's cash for one loan is not our idea. What happens to it after a freeze or a take-back is the difference.** We found no other project on any chain where cash that a buyer locked for one loan before it opened still goes to the lender after the fund company freezes the pledged shares or takes them back. Our search, on 25 and 27 December 2026, was not exhaustive. In the closest ones we read that lock a buyer's cash ahead, a freeze of the account that holds the shares stops the payment, and a take-back is the lender's loss or is not handled. In ordinary finance, a cash-backed guarantee has long done this.

[Stayput](https://github.com/Hilda26/stayput) is the closest: its buyer pays only for shares the borrower's account can still hand over, so a freeze makes its lender wait and a take-back can cost its lender money. Ours pays the lender from the locked cash in both cases, once the loan is due or in liquidation, and it is our buyer who waits or loses. [Outro, two projects called Standby, Covenant and others](docs/market.md#how-it-differs) are compared in the market document.

On Blend, three things come together: the code is unchanged, the issuer never approves the pool, and a take-back spares the other loans. The same search found [no other Blend market that does all three](docs/market.md#4-competitors-and-prior-art). The price is capital: at least one USDC stays locked for every USDC borrowed.

## The contracts

Four contracts are the product. The [optional parts](docs/reference.md#contracts) are separate.

- [`covered-escrow`](contracts/covered-escrow/src/lib.rs) holds one loan: the buyer's USDC, the shares and the Blend debt.
- [`cover`](contracts/cover/src/lib.rs) creates the escrows and issues NOTE, a receipt for the shares in them.
- [`note`](contracts/note/src/lib.rs) is that receipt. Blend takes it as collateral, never the shares.
- [`pool-governor`](contracts/pool-governor/src/lib.rs) is the pool's admin. Its owner cannot push a live loan into liquidation through settings.

The other folders in `contracts/`:

| Folders | What they are for |
|---|---|
| `reserve-quote`, `issuer-controller` | Optional: pay the buyer a fee, and let the issuer's approvals run through a contract |
| `open-desk`, `drill-desk`, `drill-oracle`, `sandbox-desk`, `sandbox-seat`, `sandbox-oracle` | Demo only: they run the app and the comparison page |
| `standby-desk`, `standby-escrow`, `standby-factory`, `guarded-feed` | A separate experiment: [buyer-funded loans](docs/buyer-funded.md) and their price feed |
| `dealer-exit`, `dealer-holder`, `valuation-guard`, `title-desk`, `title-escrow` | Other experiments; no covered loan uses them |
| `loan-escrow`, `cover-standin` | For tests; the first is also the comparison loan |

### A short tour of `covered-escrow`

[`open`](contracts/covered-escrow/src/lib.rs#L454) needs the borrower's and the buyer's signatures for the exact amounts, and refuses a loan larger than the locked cash. It then takes the shares, posts NOTE to Blend and sends the USDC to the borrower.

[`settle`](contracts/covered-escrow/src/lib.rs#L678) closes the loan. The buyer's cash repays the whole Blend debt, and the caller adds what is missing, up to a limit it signed. After a late partial liquidation the buyer pays at most its share, and Blend's backstop takes the remaining debt. Either way nothing is left in Blend, and the shares need not move, so a freeze cannot stop it. The buyer collects later with [`claim`](contracts/covered-escrow/src/lib.rs#L844).

## How to run the checks

**Our public records.** With only Node 24, on Windows, Mac or Linux, in about two minutes:

```bash
cd keeper
npm run check:public
```

It compares the testnet records in this repository with Stellar: amounts, parties, steps and times. Each claim gets one line with a link to its transaction: `PASS`, `FAIL`, `OPEN` for what is not finished, or `COULD NOT CHECK` when the network gives no answer. On 27 December 2026 it gave 32 passed and 0 failed. After about 7 days Stellar's RPC no longer keeps a transaction's balances, so the balances come from the saved receipts in [`deployments/`](deployments) and the line says so. `COULD NOT CHECK` is for when the network gives no answer. The buyer-funded loans have [their own check](docs/buyer-funded.md).

**The contracts.** Only these need Linux: the records check above and the web app below run anywhere with Node 24. Use Linux or WSL Ubuntu with Git, Make, a C compiler, Python 3 and rustup. Only `make verify` also needs [Stellar CLI 30.0.1](https://github.com/stellar/stellar-cli/releases/tag/v30.0.1).

```bash
export CARGO_TARGET_DIR="$HOME/perihelion-target"
cargo test -p gates experiment_a_frozen_escrow_settlement_and_recovery   # both frozen loans
make verify   # Blend's files match their recorded hashes; 22 of our contracts, rebuilt, match the committed files or hashes
make test-core   # every test except the slow buyer-funded ones
make test     # everything; the buyer-funded tests alone take 10 to 20 minutes
```

**The web app.** With Node 24:

```bash
cd web
npm ci
npm run dev   # then open http://localhost:5173
```

Its buttons send real testnet transactions, like the live site's.

[All commands, and what `make verify` leaves out](docs/reference.md#commands).

## Limits

- Lenders can still lose money. The locked cash covers a freeze or a take-back, not everything. A late auction fill can cost Blend's backstop the whole loan. A stranger with USDC, or NOTE from a liquidation, can default on purpose, empty the backstop, which cannot be refilled, and take part of the lenders' money. New loans then stop; open covered loans still close. Our keeper, a bot that closed one public loan after its due time, does not prevent this. [Details and tests](SECURITY.md#operational-and-issuer-limits).
- The cash is locked one to one: at least one USDC waits for every USDC borrowed. In [two testnet loans](docs/yield-cash.md) that cash was a test dollar that gains value while it waits, and both loans closed.
- Testnet only, with test assets and a mock price. The recorded loans used our own accounts. No real issuer, buyer or lender has joined.
- In the app either side of a loan may give the issuer's order on it; a real issuer decides alone. A drill moves the price for one loan only; a real fall hits everyone. Our setup accounts [can still sign](docs/reference.md#the-practice-markets).
- No outside or human audit. AI agents reviewed the code on 19 December 2026, and it has changed since. [Not production-ready](SECURITY.md).
- The issuer must approve our `cover` contract once, each loan's escrow, and anyone receiving shares.
- A freeze does not close a loan. The borrower can close it at any time. Others can once it is due, in a live auction or free of debt, perhaps adding cash.
- If Blend pauses new borrowing in the pool, a loan in a live auction normally cannot close for about 25 minutes. Whoever queues half of the backstop for withdrawal, or empties it, can cause this.
- If the shares are taken back, the buyer loses the cash that closed the loan. Liquidators can lose too.
- No guaranteed price, return or share delivery, and no production price guard. The market cannot use USDC in existing Blend pools.
- [Buyer-funded loans](docs/buyer-funded.md) are a separate experiment beside the four product contracts, and there the buyer's own cash is at risk: when Blend starts an auction in that pool, somebody has about 17 minutes to take it out. No guarantee covers that, and no service of ours watches for it. In a local test where nobody acted, 805 USDC became 81.
- Paying the buyer a fee needs a separate contract, `reserve-quote`, and an issuer that uses our `issuer-controller`. We set the rate in our [recorded runs](docs/market.md).

## Read more

- [Market](docs/market.md) and [first customer](docs/pilot.md)
- [What the buyer pays and gets](docs/ECONOMICS.md)
- [Integration guide](docs/integration.md) and [guide for issuers](docs/issuer-integration.md)
- [Reference](docs/reference.md)

## License

Our code: [Apache License 2.0](LICENSE). Third-party files keep [their own licenses](THIRD_PARTY_NOTICES.md).
