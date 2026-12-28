# Perihelion

**If the shares freeze, locked cash repays the lender.**

Before a loan against tokenized fund shares opens, a discount buyer locks at least as much USDC as lent. If the issuer freezes or takes back the shares, that cash repays the lender once due; the buyer waits or loses it. The borrower can close from that cash any time; anyone once due or in liquidation. The lender is a Blend pool on Stellar, unchanged; shares never enter it. Plain Blend with the same cash locked can also repay in a freeze, but there the issuer must approve the pool and a take-back can hit another borrower ([what the tests show](#what-the-tests-show)).

**Try it on public testnet: four presses, no wallet, about a minute.** In [the app](https://perihelion.gudman.xyz/app) press "Start with a free test account", "Borrow 800.00 test dollars", "Freeze the shares" and "Let the locked cash pay". Lenders are paid while shares stay frozen; the borrower can also let the locked cash pay before due.

**Judges: [the whole entry on one screen](docs/judges.md).**

| If the borrower does not pay and the issuer | Buyer pays only when it gets the shares | Buyer pays first: Perihelion |
|---|---|---|
| **freezes the shares** | The lender waits ([try it](https://perihelion.gudman.xyz/try)) | Lender paid from locked cash once due; buyer waits |
| **takes the shares back** | The lender can lose | Lender paid from locked cash once due; buyer loses |

**On record, with separate accounts.** Our issuer [froze](https://stellar.expert/explorer/testnet/tx/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50) one loan's shares; another [closed it](https://stellar.expert/explorer/testnet/tx/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c) with cash only, [locked before the loan](https://stellar.expert/explorer/testnet/tx/e1c6b4d7703af546c60276b1fa0bf0339d653bda0b04e8ededda070f3128f45f). The same issuer [took back](https://stellar.expert/explorer/testnet/tx/c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de) another loan's shares; it [closed](https://stellar.expert/explorer/testnet/tx/34524292801347c79ae0b83e8fab918c8a515e7862699dd60bd3c45eb13916c7) at its buyer's loss. If Stellar Expert says "not found", Horizon has [the freeze](https://horizon-testnet.stellar.org/transactions/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50) and [the closing](https://horizon-testnet.stellar.org/transactions/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c).

<img src="docs/images/frozen-loan.png" width="680" alt="A frozen practice loan in the app: shares unsellable, locked test dollars pay, lenders owed 800">

*The app after a freeze, offline local run; live, each step is a testnet transaction.*

[Watch the film, 3 minutes](https://youtu.be/N64U09xBCAU) · [Site](https://perihelion.gudman.xyz) · [Run the checks](#how-to-run) · [Limits](#limits)

## What you can do in the app

All test money. Our program plays whoever is missing; My positions links every step's transaction. In [the app](https://perihelion.gudman.xyz/app) you can borrow and repay, back a loan as buyer or issuer, freeze or take back shares, lower the price and try Blend's auction, close a stranger's due loan, or lend to the pool. Auction bidding and exchanging a won receipt for shares (about a day) are [recorded](docs/testnet/covered-market.md) only. One late bid left 1.1254004 USDC of debt on Blend's backstop; we repaid it.

## What the tests show

These are local tests. The 380-test suite runs against Blend's own contract files.

| What we claim | Contract function | Test that shows it |
|---|---|---|
| Frozen: an unrelated account closes our loan, and the buyer's cash repays the whole debt | [`settle`](contracts/covered-escrow/src/lib.rs#L678) | [`experiment_a_frozen_escrow_settlement_and_recovery`](gates/src/audit.rs#L451) |
| Taken back: once due, an unrelated account closes the loan from the buyer's cash, and another borrower's open loan is untouched | [`settle`](contracts/covered-escrow/src/lib.rs#L678) | [`stranger_closes_taken_back_loan_when_due_and_other_open_loan_is_untouched`](gates/src/attacks.rs#L3944) |
| The buyer can cancel before the loan opens, but not after | [`cancel`](contracts/covered-escrow/src/lib.rs#L511) | [`buyer_can_cancel_funded_escrow`](gates/src/attacks.rs#L1789) |
| Frozen: the same call fails on our comparison loan, which has the same cash locked but puts the shares themselves inside Blend | [`settle`](contracts/loan-escrow/src/lib.rs#L190) in `loan-escrow` | [`experiment_a_frozen_escrow_settlement_and_recovery`](gates/src/audit.rs#L451) |
| A liquidator without the issuer's approval never gets the shares | [`check_transfer`](contracts/note/src/lib.rs#L171) in `note` | [`outsider_fill_cannot_take_note_or_gated`](gates/src/attacks.rs#L230) |

More: [every rule with its tests](SECURITY.md#invariants-and-the-tests-that-pin-them) and [what the comparison loan fails](SECURITY.md#raw-shares-with-the-same-cash).

## Who needs it, and how it differs

Three need moments: a dealer with no inventory, a position too large to sell quickly, a holder who will not sell.

**Lenders have said what stops them,** though not about us: Templar's head [would need](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/) "approved liquidators" and an assured way to redeem before lending against gated fund tokens, and LlamaRisk, reviewing a fund for Aave, [noted](https://governance.aave.com/t/arfc-onboard-hinc-neuberger-securitize-high-income-tokenized-fund-to-aave-horizon/25500) that the firms expected to buy in a liquidation had only indicated how much, not committed it.

**We expect the need to be largest where shares are slow to cash out.** We [checked six real assets](https://perihelion.gudman.xyz/market#assets), including SPX, VALTS and CRDT (two-day redemptions). **[WisdomTree's WTGX](docs/pilot.md) is the simplest first integration:** on 22 December 2026, 592 of 594 approved accounts could approve a loan with their key; none of 1,019 holding Franklin Templeton's BENJI could ([result](scripts/market/holder-scan-2026-12-22.json), [script](scripts/market/holder_scan.py)). It sells quickly, so the need there is narrow; its issuer must still approve each loan. None has joined; we have asked no holder.

**Why lock cash?** A dealer willing to own shares needs issuer approval to receive them, not to lock cash. The buyer locks 860 USDC behind an 850 USDC loan for 30 days and is paid 4.24; scaled to $100,000, that fee is about $493, and a take-back costs it about $98,800. Lending at 5% earns only 0.71 USDC less, and one take-back costs about 200 such fees. A dealer not wanting shares should [simply lend](docs/pilot.md#2-reserve-provider-decision-sheet).

**Locking a buyer's cash for one loan is not our idea. What happens to it after a freeze or a take-back is the difference.** We found no other project on any chain where cash a buyer locked for one loan before it opened still goes to the lender after the fund company freezes the pledged shares or takes them back. Our search, on 25 and 27 December 2026, was not exhaustive. In the closest ones we read, a freeze of the account that holds the shares stops the payment, and a take-back is the lender's loss or is not handled.

[Stayput](https://github.com/Hilda26/stayput) is the closest: a freeze makes its lender wait and a take-back can cost it money. Ours pays the lender from the locked cash in both cases, once due or in liquidation; our buyer waits or loses. [Others](docs/market.md#how-it-differs) are in the market document.

On Blend, code unchanged, the issuer never approves the pool, a take-back spares other loans; one USDC stays locked per USDC borrowed.

## The contracts

Four product contracts; [optional parts](docs/reference.md#contracts) are separate:

- [`covered-escrow`](contracts/covered-escrow/src/lib.rs) holds one loan: buyer's USDC, shares and Blend debt.
- [`cover`](contracts/cover/src/lib.rs) creates escrows and issues NOTE, a receipt for shares in them.
- [`note`](contracts/note/src/lib.rs) is that receipt; Blend takes it as collateral, never the shares.
- [`pool-governor`](contracts/pool-governor/src/lib.rs) is pool admin; its owner cannot push a live loan into liquidation via settings.

[`open`](contracts/covered-escrow/src/lib.rs#L454) needs both signatures for the exact amounts, refuses a loan above the locked cash, takes the shares, posts NOTE to Blend and sends the USDC to the borrower. [`settle`](contracts/covered-escrow/src/lib.rs#L678) closes the loan: the buyer's cash repays the Blend debt, the caller adds any missing part up to a signed limit, Blend's backstop takes late-liquidation debt, nothing stays in Blend, and a freeze cannot stop it; [`claim`](contracts/covered-escrow/src/lib.rs#L844) collects later.

Elsewhere in `contracts/`: optional `reserve-quote` and `issuer-controller`; demo desks plus `earn-oracle` and `earn-window`; tests use `loan-escrow` and `cover-standin`. Experiments no covered loan uses: `standby-*`, `dealer-*`, `valuation-guard`, `title-*`, `guarded-feed` ([buyer-funded loans](docs/buyer-funded.md)); [reference](docs/reference.md).

## How to run

With Node 24, no keys or environment variables are needed:

```bash
cd web
npm ci        # once
npm run dev   # the one command that starts the demo; then open http://localhost:5173
```

Live app, no setup: https://perihelion.gudman.xyz/app.

**Our public records.** In about two minutes:

```bash
cd keeper
npm run check:public
```

It installs its packages and compares testnet records with Stellar: amounts, parties, steps, times. Each claim gets a line linking its transaction: `PASS`, `FAIL`, `OPEN`, or `COULD NOT CHECK`; on 27 December 2026, 32 passed and 0 failed. After 7 days Stellar's RPC drops balances, so saved [`deployments/`](deployments) receipts are used. Buyer-funded loans have [their own check](docs/buyer-funded.md).

**The contracts.** Linux or WSL Ubuntu with Git, Make, a C compiler, Python 3 and rustup; `make verify` also needs [Stellar CLI 30.0.1](https://github.com/stellar/stellar-cli/releases/tag/v30.0.1).

```bash
export CARGO_TARGET_DIR="$HOME/perihelion-target"
cargo test -p gates experiment_a_frozen_escrow_settlement_and_recovery   # both frozen loans
make verify   # Blend hashes match; 22 rebuilt contracts match committed files or hashes
make test-core   # all but the slow buyer-funded tests
make test     # everything; buyer-funded alone 10 to 20 minutes
```

[All commands](docs/reference.md#commands).

## Limits

- **Testnet only, not production-ready.** Test assets, mock price, our accounts; no real issuer, buyer or lender has joined. No outside or human audit; AI review 19 December 2026, changed since. [Details](SECURITY.md).
- **Lenders can still lose money.** Locked cash does not cover everything: a late auction fill can cost Blend's backstop the whole loan; a stranger can default on purpose, empty the unrefillable backstop and take lenders' money. A take-back costs the buyer that cash; liquidators can lose too. [Details and tests](SECURITY.md#operational-and-issuer-limits).
- **Cash is locked one to one:** at least one USDC waits per USDC borrowed. [Two testnet loans](docs/yield-cash.md) used a test dollar that gains value; both closed.
- **Issuer powers and approvals.** The issuer must approve `cover` once, each loan's escrow, and anyone receiving shares; it decides alone (in the app either side gives its order). A fee needs `reserve-quote` and `issuer-controller`. A drill moves one loan's price; a real fall hits all.
- **Timing and markets.** A freeze does not close a loan. If Blend pauses borrowing, a live-auction loan normally cannot close for about 25 minutes. No guaranteed price, return or share delivery, no production price guard; the market cannot use USDC in existing Blend pools.
- **Experiments are separate.** [Buyer-funded loans](docs/buyer-funded.md) risk the buyer's cash: on a Blend auction there, somebody has about 17 minutes to exit, with no guarantee or service watching; locally, 805 USDC became 81.

## Read more

- [Market](docs/market.md) and [first customer](docs/pilot.md)
- [What the buyer pays and gets](docs/ECONOMICS.md)
- [Integration guide](docs/integration.md) and [guide for issuers](docs/issuer-integration.md)
- [Reference](docs/reference.md)

## License

Our code: [Apache License 2.0](LICENSE). Third-party files keep [their own licenses](THIRD_PARTY_NOTICES.md).
