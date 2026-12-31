# Pilot brief

## First customer

Our planned first customer is a company that holds WisdomTree's WTGX and needs USDC after the fund's 3:30 p.m. New York cut-off. WTGX's rules match what we built and most funded accounts can sign for themselves. It can be sold or redeemed quickly, so the need there is narrow: an empty dealer inventory, a large position, or a holder who does not want to sell. No issuer has joined yet. The need is larger for [funds that are slow to cash out](market.md#where-the-need-could-grow).

This brief sets out that first pilot: the holder, the buyer's side of the deal, and what each issuer would have to accept. It is a proposal. It is not a term sheet, a quote or an endorsement, and no borrower, dealer or lender has joined either.

## 1. A WTGX treasury after the daily cut-off

**The holder:** a corporate or fund treasury that holds WTGX, WisdomTree's tokenized US government money-market fund share on Stellar. The public Horizon scan on 22 December 2026 (`scripts/market/holder-scan-2026-12-22.json`) reads the WTGX issuer account `GDMBNMFJ3TRFLASJ6UGETFME3PJPNKPU24C7KFDBEBPQFG2CI6UC3JG6` (home domain `stellar.wisdomtree.com`) with approval required, revocable and clawback enabled. Horizon lists 30,444 accounts with a WTGX trustline: 1,225 are authorized, 431 may only maintain existing holdings and 28,788 are unauthorized. Of the authorized accounts, 594 have a positive balance and the total is about 1.45 million units. On 592 of the 594, the account's own key can approve a transaction by itself; on 457 of those, two shared outside keys can also do it together. The ledger does not show who holds the keys. Only 25 accounts hold 10,000 shares or more, so the pilot should start with one of those. The fund is small today, about $1.45 million at a $1.00 share price, so a pilot here is a small pilot.

**What happens:** the treasury needs USDC after the fund's 3:30 p.m. ET cut-off, and expects a payment that will cover it. Its first choice should be to sell. The [WTGXX FAQ](https://dataspanapi.wisdomtree.com/pdr/documents/WEBSITE_FUND_DETAILS/WDT/US/EN-US/WTGXX_3/) says orders received after 3:30 p.m. ET are processed at the next business day's NAV, and that WisdomTree Securities, a broker-dealer, buys and sells shares as principal from its own inventory at any hour, including weekends and holidays. Sales are currently without transaction commissions, pricing is shown in WisdomTree Connect, and trading pauses when the inventory runs out, generally until the next business day. Perihelion is for the narrower cases when selling is not enough: the inventory is empty, the position is too large for it, or the holder does not want to sell. We have not yet confirmed with a holder how often any of these cases happens.

**How the loan works:**

1. The treasury (borrower) holds WTGX and wants USDC without selling.
2. An issuer-approved reserve buyer, such as a dealer, locks a fixed USDC reserve in a new escrow for that one loan before the borrower draws.
3. The WTGX issuer authorizes the escrow on the token once. The borrower deposits the shares. A cover contract mints restricted NOTE one for one against them. The escrow supplies NOTE to an unmodified Blend v2 pool and borrows USDC for the borrower.
4. The borrower repays from the incoming payment. The escrow burns NOTE, returns the shares to the borrower and returns the full reserve to the buyer.
5. If the borrower does not repay and the loan is settled or liquidated, the buyer's cash repays the Blend loan and the buyer can claim the shares the issuer has authorized it to receive, up to its capped share. If the issuer freezes or claws back the shares, the buyer may receive few shares or none. If the loan is settled before an outsider fills the auction, the Blend loan is repaid from the buyer's cash, and whoever settles adds any interest above the reserve.

The issuer already expects this use. Its [WTGXX FAQ](https://dataspanapi.wisdomtree.com/pdr/documents/WEBSITE_FUND_DETAILS/WDT/US/EN-US/WTGXX_3/) says its tokenized structure enables integrations for use as collateral in lending, margin and liquidity protocols (read 22 December 2026). That is a stated aim, not an approval of Perihelion.

**Why not BENJI first.** Franklin Templeton's BENJI is much larger: the same 22 December Horizon scan lists 2,609 accounts with a BENJI trustline, 1,414 authorized accounts, 1,019 funded authorized accounts (plus one unauthorized account holding 25.2 units) and about 1.05 billion units. None of the 1,019 funded authorized BENJI accounts can sign alone with the holder's own key: every funded account has master key weight 0 and the same 14 shared outside signer keys (ten with weight 3 and four with weight 1), so a holder transaction needs an outside signer. In practice, a BENJI holder cannot open or authorize a Perihelion loan without one of those outside signers agreeing first. That is a real onboarding requirement, not a contract problem.

**Spiko** is larger still (nine funds, about $2.4 billion on Stellar at the 19 December [rwa.xyz](https://app.rwa.xyz/networks/stellar) check), but its tokens use a Soroban permission manager and redemption manager rather than the classic issuer flags Perihelion reads. Supporting Spiko needs a dedicated adapter and tests against its contracts, described in [docs/issuer-integration.md](issuer-integration.md). It is not supported today.

**What backs this today.** The behaviour of the loan is shown by local tests against Blend's own contract files (`gates/src/audit.rs`, `gates/src/attacks.rs`, `gates/src/covered.rs`); [docs/conformance.md](conformance.md) has the test names and results. The market is [live on public testnet](testnet/covered-market.md) with test assets and our own accounts. Covered loans have run on it, among them one repaid, one closed after a liquidation auction, one frozen and one taken back.

## 2. Reserve-provider decision sheet

**Why would a buyer not simply lend the treasury USDC directly?** Direct lending is simpler and pays interest right away. A direct lender takes the treasury's credit risk, has no claim on the WTGX shares, and needs a credit line and paperwork. The reserve buyer's role is different: it locks USDC specifically to buy the gated shares if the loan fails. It is paid a fee for taking that risk, and the fee does not cover the loss if the shares are taken back. In finance terms it works like a cash-secured put: the buyer sells someone the right to sell shares at a set price and holds the cash to honour it. That fits an approved dealer, or the issuer's own dealer, that already holds or places these shares and can earn a fee for providing the facility. It is not free money. The core contracts pay the reserve buyer nothing when the borrower repays, and the reserve sits idle. The fee needs the separate quote contract.

**Our example.** The buyer locks 860 USDC behind an 850 USDC loan on 1,000 shares. The borrower pays a fee of 6.00% a year on the 860, counted by the day and paid when the loan opens. For 30 days that is `860 * 0.06 * 30 / 365 = 4.24` USDC; for one day it is 0.14. The fee is for the days quoted and is not refunded if the borrower repays early.

The table gives each choice the same 860 USDC for the same 30 days, with shares bought or pledged at 1.00. We use 5% a year for both the direct loan and the income on the shares. That rate is illustrative, not market data, and nothing here is a quote or a promise of return. Blend's interest is left out: if the loan is not repaid, the buyer also pays it from the 10 USDC above the loan.

| Choice for 860 USDC | All goes well, shares stay at 1.00 | Treasury does not repay, shares at 0.90 | Issuer takes the shares back, treasury does not repay |
|---|---|---|---|
| **1. Lend it to the treasury directly** | +3.53 (`860 * 0.05 * 30 / 365`) | Up to -860. The lender has no claim on the shares unless it negotiated one. | Up to -860 |
| **2. Buy 860 shares** | +3.53 of share income, same sum | -82.47 (`860 * 0.90 - 860 + 3.53`) | Up to -860 |
| **3. Lock it as a reserve, core contracts, no fee** | 0 | +50 (`1,000 * 0.90 - 850`) | -850 |
| **4. Lock it as a quoted reserve, 6.00% fee** | +4.24 | +54.24 (`50 + 4.24`) | -845.76 (`4.24 - 850`) |

Rows 3 and 4 assume that no outside bidder took part of the collateral, and that the issuer lets the buyer receive the shares. If the shares are frozen, the buyer waits. The gain at 0.90 is on paper until the shares are sold or redeemed.

**What the table says.** When all goes well, the fee beats the direct loan by only 0.71 USDC (`4.24 - 3.53`). The main gain is the discount: a price fall of about 0.6% lets the buyer take all the shares for the debt. The fee is paid for taking the risk and does not cover the loss. When the issuer takes the shares back, the buyer loses the cash used to repay the lender, not all it locked; it gets the rest back. One such loss equals the fees of about 200 repaid 30-day loans (`845.76 / 4.24`). A desk that does not want the shares should lend directly.

**The quoted reserve is a separate contract.** `contracts/reserve-quote` has 17 gate tests with mocked authorization trees (`gates/src/quotes.rs`), and it ran on public testnet with signed transactions from our own accounts ([results](market.md)). The gate tests used [earlier terms of their own](ECONOMICS.md#measured-quote-terms), not our price. For the borrower our fee is 51.60 USDC a year (`860 * 0.06`), about 6.1% of the 850 USDC loan, plus Blend's interest. October's institutional repo on Stellar cost 3.98% a year, against a sovereign bond (USDM1) rather than fund shares ([Dealroom](https://dealroom.co/news/165429-first-institutional-repo-on-stellar-runs-72-automated-rolls-at-3-98/)). We set the 6.00%; no desk has agreed to it. A desk may ask for more, for a lower loan-to-value, or for cash that earns while it waits.

**Capital intensity.** In our example the buyer's 860 USDC and Blend's 850 USDC stand behind an 850 USDC loan: `1,710 / 850`, about 2.01 USDC per USDC borrowed before backstop capital. That is a real economic cost, not efficient capital use.

**How each side earns:**

- **Borrower:** gets USDC without selling its shares, keeps the fund exposure and income, and pays Blend interest plus any quoted premium (the premium is not in the core contracts). If it defaults, it loses the shares.
- **Reserve buyer:** earns the quoted premium when the quote contract is used, or a discount on shares received at settlement. In the core contracts it earns nothing on repayment and carries the opportunity cost, price risk and clawback risk.
- **USDC lenders on Blend:** supply USDC and earn the Blend interest borrowers pay. They are exposed to Blend's own bad-debt and backstop rules; a late outside auction fill can push part of a loss to Blend's backstop depositors, as the submission states. A stranger's [planned default in the shared pool](../SECURITY.md#operational-and-issuer-limits) can also empty the backstop and take part of their money, and our keeper does not prevent it.
- **Issuer:** keeps control over who may hold, receive or lose the shares, and keeps its issuer records; it earns no fee from the contracts. An issuer's own dealer can be the reserve buyer, so the party that controls freeze or clawback risk can be paid to stand behind it (inference, not an arrangement).

**What the reserve provider should ask before committing:** what minimum premium or acquisition discount does it need; will the issuer permit the escrow, the cover and the indirect exposure through a seized NOTE position; how does the issuer treat contract custody and income accrual while shares sit in escrow or the cover's pool; can it hold the shares if settlement happens, and how long does issuer authorization take; what happens on early repayment, blocked delivery or clawback.

## 3. Issuer fit

These are our assessments from public sources, not approvals or partnerships.

### WisdomTree WTGX (first assessment)

**Public facts (Horizon scan, 22 December 2026):** issuer `GDMBNMFJ3TRFLASJ6UGETFME3PJPNKPU24C7KFDBEBPQFG2CI6UC3JG6`; home domain `stellar.wisdomtree.com`; approval required, revocable and clawback enabled; 30,444 trustline accounts, of which 1,225 are authorized; 594 funded accounts with about 1.45 million units; on 592 of the 594 funded accounts the account's own key can approve a transaction by itself. It is small. The WTGXX FAQ (read 22 December 2026) describes collateral and lending integrations, a 3:30 p.m. ET processing cutoff and time-based income allocation; WisdomTree's onchain secondary market is an existing competing route, with sales currently without commission while its inventory lasts.

**Questions to evaluate:** whether the per-loan escrow and the cover's pooled custody are acceptable; how approved contracts appear in issuer records and what authorization process applies to the cover, each escrow and each redeemer; whether NOTE's indirect exposure is acceptable, since a liquidation bidder can hold seized NOTE without being approved for WTGX; how income accrual and time-based allocation are assigned while shares are in escrow or the cover's pool; whether a dealer can commit reserve inventory and receive the shares after issuer approval; and whether the read-only transfer-agent reconciliation report in `keeper/` gives the records the issuer needs.

### Franklin Templeton BENJI (scale case, blocked on outside signers)

**Public facts (Horizon scan, 22 December 2026):** issuer `GBHNGLLIE3KWGKCHIKMHJ5HVZHYIK7WTBE4QF5PLAKL4CJGSEU7HZIW5`; home domain `www.franklintempleton.com`; approval required, revocable and clawback enabled; 2,609 trustline accounts, 1,414 authorized accounts, 1,019 funded authorized accounts (plus one unauthorized account holding 25.2 units), about 1.05 billion units. None of the 1,019 funded authorized accounts can sign alone: every funded account has master key weight 0 and the same 14 outside signer keys (ten with weight 3 and four with weight 1), so any one of those ten weight 3 keys can approve a transaction for the account. Whoever runs those keys must sign before a BENJI holder can open or approve a loan. That makes BENJI the large prize but not the first pilot unless those outside signers are brought in. Franklin's token-level controls are documented in its [Stellar case study](https://stellar.org/case-studies/franklin-templeton); a crypto exchange offers stablecoin credit against Franklin shares ([report](https://cointelegraph.com/news/bybit-accepts-franklin-templeton-tokenized-funds-trading-collateral)), which shows demand for this kind of borrowing, and an SDF [case study](https://stellar.org/case-studies/nonco) describes a trading firm using BENJI as collateral for a derivatives trade. No Franklin approval or partnership exists.

### Spiko (needs an adapter)

Spiko publishes Soroban token, permission-manager and redemption-manager contracts ([addresses](https://docs.spiko.io/documentation/tokenization/addresses/)), not classic issuer flags. Perihelion's checks call Stellar Asset Contract operations such as `authorized` and `set_authorized`; they have not been tested against Spiko's contracts. An adapter that reads Spiko's permission manager and handles its redemption timing would be required, with tests, before any compatibility claim. No Spiko approval or integration exists.

### Transfer-agent reconciliation

The read-only report in `keeper/` (`npm run reconcile`, described in [docs/issuer-integration.md](issuer-integration.md#4-transfer-agent-reconciliation-report)) lists holders, custody addresses, time in escrow or cover custody, authorization, pending claims, final delivery and unresolved income questions. It signs nothing, sends no transaction and has not been used by an issuer or transfer agent.

## 4. Decisions to seek from prospective participants

Answers will be recorded with their dates, including objections and refusals, and feedback, testnet participation, pilot interest and binding commitments will be kept apart:

- **Borrower:** would a WTGX treasury use this financing after the cutoff, for how long, and at what cost versus selling or redeeming?
- **Reserve desk:** what minimum premium, acquisition discount and exposure limit would it require, and why would it choose this over direct lending?
- **Issuer or transfer agent:** would it permit the escrow, the cover and the indirect exposure through seized NOTE?

An independent desk funding even one properly authorized test transaction would be stronger evidence than another internally funded demonstration. None exists yet.
