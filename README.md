# Perihelion

**The issuer can take the shares back, and the lender is still paid.**

Before a loan against tokenized fund shares opens, a buyer who wants the shares at a discount locks at least as much USDC as is lent, in that loan's own contract. If the issuer then takes the shares back, that cash repays the lender, a Blend pool on Stellar with Blend's code unchanged. The borrower can close the loan from the cash at any time; anyone can once the loan is due or in liquidation, and whoever closes adds any interest the cash does not cover. The buyer loses the cash used to repay the lender, not all it locked; it gets the rest back. The fee is paid for taking the risk and does not cover the loss. Every other open loan is untouched. A freeze ends the same way, except that the buyer gets the shares once the freeze is lifted. The shares never enter the pool.

**The four product contracts:** [`covered-escrow`](contracts/covered-escrow/src/lib.rs), [`cover`](contracts/cover/src/lib.rs), [`note`](contracts/note/src/lib.rs) and [`pool-governor`](contracts/pool-governor/src/lib.rs).

**Press it on public testnet: four presses, no wallet, about a minute.** In [the app](https://perihelion.gudman.xyz/app) press "Start with a free test account", "Borrow 800.00 test dollars", "Take the shares back" and "Let the locked cash pay". The lenders are paid in full from the locked cash while the shares are gone. "Freeze the shares" sits under the take-back button. As the borrower you can let the locked cash pay before the due date; anyone else waits until it is due.

**Judges: [the whole entry on one screen](docs/judges.md).**

**On record, with separate accounts.** On 24 December 2026 our test issuer [took back](https://stellar.expert/explorer/testnet/tx/c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de) one loan's shares. Once it was due, an account with no part in the loan [closed it](https://stellar.expert/explorer/testnet/tx/34524292801347c79ae0b83e8fab918c8a515e7862699dd60bd3c45eb13916c7) with the cash [locked before the loan opened](https://stellar.expert/explorer/testnet/tx/66c1f718fa78c291870fe5aeaa77b8b1f9c7cf319fe5b513d50abc5fe9e3ea73), plus 0.0000066 USDC of interest: the lenders were repaid and the buyer lost its 17 USDC. The same issuer [froze](https://stellar.expert/explorer/testnet/tx/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50) another loan's shares, and the same outside account [closed that one](https://stellar.expert/explorer/testnet/tx/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c) from its [locked cash](https://stellar.expert/explorer/testnet/tx/e1c6b4d7703af546c60276b1fa0bf0339d653bda0b04e8ededda070f3128f45f). If Stellar Expert says "not found", Horizon has [the take-back](https://horizon-testnet.stellar.org/transactions/c2331307e0a5bd673e48a0296246f1d7dca87da42e787db6fff9aa8f244fd8de), [its closing](https://horizon-testnet.stellar.org/transactions/34524292801347c79ae0b83e8fab918c8a515e7862699dd60bd3c45eb13916c7), [the freeze](https://horizon-testnet.stellar.org/transactions/326831b4696af2faec026b6f52eb14a9a90613dfb2e8e2cd9e84391100dcba50) and [its closing](https://horizon-testnet.stellar.org/transactions/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c).

| If the borrower does not pay and the issuer | Buyer pays only when it gets the shares | Buyer pays first: Perihelion |
|---|---|---|
| **takes the shares back** | The lender can lose | Lender paid from locked cash once due; buyer loses the cash used |
| **freezes the shares** | The lender waits ([try it](https://perihelion.gudman.xyz/try)) | Lender paid from locked cash once due; buyer waits |

<img src="docs/images/taken-back-loan.png" width="680" alt="A live practice loan in the app on Stellar testnet after a take-back: the lenders were paid in full, 800.00 test dollars from the locked cash; 0 shares left, taken by the fund, nothing to sell; the borrower kept 800.00; the buyer lost 799.84 and got 200.00 back">

*A take-back, the first row of the table, after pressing "Take the shares back" and then "Let the locked cash pay" as the borrower, before the due date. Captured from the live testnet practice market at [perihelion.gudman.xyz/app](https://perihelion.gudman.xyz/app) on 31 December 2026, with a new free test account and test money only. Each step is a testnet transaction; the locked 1,000.00 covered the debt, so nobody added interest.*

**Optional test market: locked cash that earns in the pool.** In a separate practice market at [the working-cash page](https://perihelion.gudman.xyz/app?market=working), the buyer's locked cash is deposited in the same Blend pool and earns interest while the loan is open; it is an optional test market, not the main product or one of the released contracts ([docs/working-cash.md](docs/working-cash.md)). On 30 December 2026, on testnet, our test issuer [took back a loan's shares](https://stellar.expert/explorer/testnet/tx/4596ed61cf6256b35b247c2b057374f1c2bb04865ca4106bfd07a0c16ee664ad) and 45 seconds later a separate test account [closed the loan](https://stellar.expert/explorer/testnet/tx/c6568f0128e8945e86a39874cd66a08ca9d505fcdfc0e4bda351c10b0b181500) from the deposit with no money of its own. A loss in the pool reaches the buyer's deposit like any lender's, so the deposit can fall below the debt and leave that loan's lenders short. On testnet the interest was almost zero.

[Watch the film, 3 minutes](https://youtu.be/W3egVZSrO8o) · [Site](https://perihelion.gudman.xyz) · [Run the checks](#how-to-run) · [Compared with plain Blend](#compared-with-plain-blend) · [Limits](#limits)

## What you can do in the app

All test money. Our program plays whoever is missing; My positions links every step's transaction. In [the app](https://perihelion.gudman.xyz/app) you can borrow and repay, back a loan as buyer or issuer, freeze or take back shares, lower the price and try Blend's auction, close a stranger's due loan, or lend to the pool. Auction bidding and exchanging a won receipt for shares (about a day) are [recorded](docs/testnet/covered-market.md) only. One late bid left 1.1254004 USDC of debt on Blend's backstop; we repaid it.

## What the tests show

These are local tests. The 403-test suite runs against Blend's own contract files.

| What we claim | Contract function | Test that shows it |
|---|---|---|
| Taken back: once due, an unrelated account closes the loan from the buyer's cash, and another borrower's open loan is untouched | [`settle`](contracts/covered-escrow/src/lib.rs#L678) | [`stranger_closes_taken_back_loan_when_due_and_other_open_loan_is_untouched`](gates/src/attacks.rs#L3944) |
| Frozen: an unrelated account closes our loan, and the buyer's cash repays the whole debt | [`settle`](contracts/covered-escrow/src/lib.rs#L678) | [`experiment_a_frozen_escrow_settlement_and_recovery`](gates/src/audit.rs#L451) |
| The buyer can cancel before the loan opens, but not after | [`cancel`](contracts/covered-escrow/src/lib.rs#L511) | [`buyer_can_cancel_funded_escrow`](gates/src/attacks.rs#L1789) |
| Frozen: the same call fails on our comparison loan, which has the same cash locked but puts the shares themselves inside Blend | [`settle`](contracts/loan-escrow/src/lib.rs#L190) in `loan-escrow` | [`experiment_a_frozen_escrow_settlement_and_recovery`](gates/src/audit.rs#L451) |
| A liquidator without the issuer's approval never gets the shares | [`check_transfer`](contracts/note/src/lib.rs#L171) in `note` | [`outsider_fill_cannot_take_note_or_gated`](gates/src/attacks.rs#L230) |

More: [every rule with its tests](SECURITY.md#invariants-and-the-tests-that-pin-them) and [what the comparison loan fails](SECURITY.md#raw-shares-with-the-same-cash).

## Who needs it

Three need moments: a dealer with no inventory, a position too large to sell quickly, a holder who will not sell.

**Lenders have said what stops them,** though not about us: the head of a lending protocol on Stellar [would need](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/) "approved liquidators" and an assured way to redeem before lending against gated fund tokens, and a risk reviewer assessing a fund for another lending protocol [noted](https://governance.aave.com/t/arfc-onboard-hinc-neuberger-securitize-high-income-tokenized-fund-to-aave-horizon/25500) that the firms expected to buy in a liquidation had only indicated how much, not committed it.

**Our planned first customer is a company that holds [WisdomTree's WTGX](docs/pilot.md) and needs USDC after the fund's 3:30 p.m. New York cut-off.** On 22 December 2026, 592 of 594 approved accounts could approve a loan with their key; none of 1,019 holding Franklin Templeton's BENJI could ([result](scripts/market/holder-scan-2026-12-22.json), [script](scripts/market/holder_scan.py)). It sells quickly, so the need there is narrow; its issuer must still approve each loan.

**Later, we expect the need to be largest where shares are slow to cash out.** We [looked at six real assets](https://perihelion.gudman.xyz/market#assets): five, including SPX and CRDT (two-day redemptions), we found on the ledger and checked; VALTS was not found on the ledger. None has joined; we have asked no holder.

**Why lock cash?** A dealer willing to own shares needs issuer approval to receive them, not to lock cash. The buyer locks 860 USDC behind an 850 USDC loan for 30 days and is paid 4.24; scaled to $100,000, that fee is about $493, and a take-back costs it about $98,800. Lending at 5% earns only 0.71 USDC less, and one take-back costs about 200 such fees. A dealer not wanting shares should [simply lend](docs/pilot.md#2-reserve-provider-decision-sheet).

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
make verify   # Blend hashes match; 23 rebuilt contracts match committed files or hashes
make test-core   # all but the slow buyer-funded tests
make test     # everything; buyer-funded alone 10 to 20 minutes
```

[All commands](docs/reference.md#commands).

## Compared with plain Blend

Plain Blend with the same cash locked can also repay in a freeze, so a freeze alone does not set covered loans apart. In plain Blend the issuer must approve the pool to hold the shares, and a take-back from the pool can fall on another borrower: in our test, whoever withdrew last got nothing, even after repaying in full. In a covered loan the issuer approves our `cover` contract and each loan's contract, never the pool, and a take-back reaches only that loan. [The tests](SECURITY.md#raw-shares-with-the-same-cash).
## Limits

- **Testnet only, not production-ready.** Test assets, mock price, our accounts; no real issuer, buyer or lender has joined. No outside or human audit; AI review 19 December 2026, changed since. [Details](SECURITY.md).
- **Lenders can still lose money.** Locked cash does not cover everything: a late auction fill can cost Blend's backstop the whole loan; a stranger can default on purpose, empty the unrefillable backstop and take lenders' money. A take-back costs the buyer the cash used to repay the lender, not all it locked; it gets the rest back. Liquidators can lose too. [Details and tests](SECURITY.md#operational-and-issuer-limits).
- **Cash is locked one to one:** at least one USDC waits per USDC borrowed. [Two testnet loans](docs/yield-cash.md) used a test dollar that gains value; both closed.
- **Issuer powers and approvals.** The issuer must approve `cover` once, each loan's escrow, and anyone receiving shares; it decides alone (in the app either side gives its order). A fee needs `reserve-quote` and `issuer-controller`. A drill moves one loan's price; a real fall hits all.
- **Timing and markets.** A freeze does not close a loan. If Blend pauses borrowing, a live-auction loan normally cannot close for about 25 minutes. No guaranteed price, return or share delivery, no production price guard; the market cannot use USDC in existing Blend pools.
- **Experiments are separate.** [Buyer-funded loans](docs/buyer-funded.md) risk the buyer's cash: on a Blend auction there, somebody has about 17 minutes to exit, with no guarantee or service watching; locally, 805 USDC became 81.

## Read more

- [Market](docs/market.md) and [first customer](docs/pilot.md)
- [What the buyer pays and gets](docs/ECONOMICS.md)
- [Integration guide](docs/integration.md) and [guide for issuers](docs/issuer-integration.md)
- [Replay of 14 mainnet take-backs](docs/replay.md): runs each recorded take-back through a plain Blend pool and ours as a hypothetical loan, not a live loan.
- [USDY on a mainnet fork](docs/asset-no-approval.md): tests opening and repaying loans that need no issuer approval and simulates freezing shares and taking them back, against the real USDY contract on a copy of mainnet state, with nothing sent to mainnet.
- [Reference](docs/reference.md)

## License

Our code: [Apache License 2.0](LICENSE). Third-party files keep [their own licenses](THIRD_PARTY_NOTICES.md).
