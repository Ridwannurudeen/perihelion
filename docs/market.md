# Market

**On 22 December 2026 we scanned every holder of two tokenized funds on Stellar mainnet. On 592 of the 594 approved accounts that hold WisdomTree's WTGX, the account's own key can approve a loan. On the 1,019 that hold Franklin Templeton's BENJI, none can**: shared outside keys have to sign. A new scan on 24 December showed the same picture: 595 of 597, and none of 1,021. [Script](../scripts/market/holder_scan.py), [22 December result](../scripts/market/holder-scan-2026-12-22.json), [24 December result](../scripts/market/holder-scan-2026-12-24.json), [details](#1-who-holds-the-shares-today).

## What lenders asked for

Each statement is public. None of these people or firms was speaking about Perihelion, has joined it or has endorsed it. Read on 27 December 2026.

| Who | What they said | What we do | Where we fall short |
|---|---|---|---|
| Co-founder and CEO of a lending protocol on Stellar, in [RedStone's report](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/), October 2026 (the quote is in a picture there) | Before it could responsibly lend against gated fund tokens it would need "approved liquidators" and an assured way to redeem. | A buyer locks the cash before the loan opens. Once the loan is due, that cash pays the lender, who does not wait for the fund ([closed on testnet while frozen](https://stellar.expert/explorer/testnet/tx/b96b3c7e23b7e60e8060920b4ba88e8d38b3970930cf9e1dfbf99bd05445f26c)). | The buyer still waits for the fund, or loses if the shares are taken back. |
| A risk reviewer for another lending protocol's real-world-asset market, in [its review of a tokenized bond fund](https://governance.aave.com/t/arfc-onboard-hinc-neuberger-securitize-high-income-tokenized-fund-to-aave-horizon/25500), 15 September 2026 | Three firms had only indicated how much they could buy in a liquidation, with no committed facility or agreed response time (15 September 2026). It wants those terms confirmed before the fund goes live, and the issuer is formalizing them. | The buyer's cash is in the loan's own contract. Without it the loan cannot open. | At least one USDC is tied up for every USDC lent, and somebody still has to send the closing transaction. |

These show the problem, not demand for our product. We found no holder or issuer asking in public to borrow against fund shares on Stellar.

## First customer

Our planned first customer is a company that holds WisdomTree's WTGX and needs USDC after the fund's 3:30 p.m. New York cut-off. WTGX's rules match what we built and most funded accounts can sign for themselves. It can be sold or redeemed quickly, so the need there is narrow: an empty dealer inventory, a large position, or a holder who does not want to sell. No issuer has joined yet. [The pilot](pilot.md).

### Where the need could grow

**We expect the need to be largest where shares are slow to cash out.** The clearest case we found is a bond, not a fund:

- **SPX**, a [bond linked to an issuer's stake in SpaceX](https://de000a4argt1.register.nyala.de/Anleihebedingungen_SpaceX_Token_ISIN_DE000A4ARGT1.pdf), is due to end on 30 January 2029 and pays in euros. Its issuer may extend it to 2031 or repay it early. RedStone valued it at $26.9 million in October 2026. On 27 December the ledger showed no way to sell it for USDC ([check](../scripts/market/exit-check-2026-12-27.json)). Its token has the freeze and take-back controls our contracts are built for, and all 101 approved accounts that hold it can sign for themselves; one of them holds 82% ([scan](../scripts/market/holder-scan-spx-2026-12-27.json)). Three things stand in the way: SpaceX shares have a public price, but we found none for this bond, which pays face value plus 85% of the issuer's gain on its stake; a German register records every transfer, and nobody has confirmed that a contract may hold the bond; and a buyer may have to hold it until 2029 or later. The terms say it can be transferred, and we found no ban on using it for a loan. The file we read does not match the fingerprint in the token's own listing, so confirm the terms with the issuer.

We also found two private credit funds launched for Stellar:

- **VALTS**, launched in October 2026, is the slow one. It [expects to let investors cash out once a quarter, within limits](https://www.crypto-reporter.com/newsfeed/victory-park-capital-and-tradable-launch-valts-tokenizing-access-to-asset-backed-credit-132476/), and its tokens have no public secondary market. We did not find the token on the public ledger, so we have not checked that our contracts fit it.
- **WisdomTree's CRDT** offers daily liquidity and [pays redemptions two days later](https://ir.wisdomtree.com/news-events/press-releases/detail/755/wisdomtree-brings-private-credit-onchain-with-the-launch-of), so the wait is short. Its token has the freeze and take-back controls our contracts are built for. On 27 December 2026, 48 of the 49 approved accounts that hold it could sign a loan alone ([scan](../scripts/market/holder-scan-crdt-2026-12-27.json)). It is tiny on Stellar: about 36,000 shares, three quarters of them in one account.

A buyer of slow shares would have to hold them, so it would want a larger discount than in our example. None of these issuers has joined, and we have asked no holder yet. [The market page](https://perihelion.gudman.xyz/market#assets) puts the same questions to six assets: five were found on the ledger, including one that does not need us; VALTS was not found on the ledger.

## Why lenders stay away

RedStone's [report of October 2026](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/) (chapter 2) describes the problem. If the issuer freezes the shares a pool holds, its lenders are left with an unsecured loan. If the issuer takes the shares back, the loan stays and nothing is behind it. In the same chapter the co-founder and CEO of a lending protocol on Stellar says that gated fund tokens would need "approved liquidators" and an assured way to redeem before it could responsibly lend against them (the quote is in a picture there). RedStone sells price feeds and a liquidation service. Neither has reviewed our project.

## Who would lock cash for this?

A dealer who wants the shares at a discount. It needs the issuer's approval to receive them, but the contracts do not check that when it locks the cash. In our example the buyer locks 860 USDC behind an 850 USDC loan on 1,000 shares. The borrower pays a fee of 6.00% a year on the 860, counted by the day and paid when the loan opens: 4.24 USDC for 30 days. Over a year that is about 6.1% of the loan, before Blend's interest. If the borrower repays, the buyer keeps the fee and gets the cash back. If not, and no outside bidder has taken part of the collateral, the buyer can collect 1,000 shares for about 850 USDC. There are two risks. If the shares are frozen, the buyer waits for the issuer to allow the transfer. If they are taken back, the buyer loses the cash used to repay the lender, not all it locked; it gets the rest back. The fee is paid for taking the risk and does not cover the loss. We set these terms on 23 December 2026; no dealer has agreed to them.

A dealer should not do this for the fee alone. Lending the same cash at 5%, our example rate, earns only 0.71 USDC less over 30 days, and one take-back costs as much as about 200 such fees. A dealer that does not want the shares should simply lend (source: our own sums in [the decision sheet](pilot.md#2-reserve-provider-decision-sheet), 24 December 2026).

The borrower pays for speed and for keeping the shares. If the loan is not repaid, or the share price falls by about 0.6% in this example, the borrower can lose them, even before the loan is due. The 0.6% figure is derived in [docs/ECONOMICS.md](ECONOMICS.md#risks) (source: [docs/ECONOMICS.md](ECONOMICS.md) and [the reserve-provider decision sheet](pilot.md#2-reserve-provider-decision-sheet); checked 22 December 2026).

The version with the fee is a separate contract, `reserve-quote` (tests in `gates/src/quotes.rs`). It ran on public testnet with our own accounts: [repaid](https://stellar.expert/explorer/testnet/tx/167a95421cda2647c0f01ef9c0d65f5cd306db77ab3b37bba129e89f9f887a0e), [closed during a liquidation auction](https://stellar.expert/explorer/testnet/tx/81f5155f28f6304f2a60c4ca096ddc53a60d3c63234bb94cd1b1eeda85cfa443), [frozen](https://stellar.expert/explorer/testnet/tx/ada97744810f35ad1600f0738f1364eff6b7ad05fa9cc5996c41e984a43b2cdc) and [taken back](https://stellar.expert/explorer/testnet/tx/07c595328926467e7330f4243d6c1d478facc9c9de8647254fafde5249c110dc). We set the rate; it is not a market price. It needs the issuer to use our `issuer-controller`. The four core contracts pay the buyer nothing when the borrower repays. The sums are in [the decision sheet for buyers](pilot.md#2-reserve-provider-decision-sheet).

In each public loan the buyer locked 860 test USDC behind an 850 test USDC loan on 1,000 test shares, and was paid a fee for one full day:

| Loan | Fee paid | Buyer's cash, fee included | Shares to the buyer | Open for |
|---|---:|---:|---:|---:|
| Repaid | 0.1413699 | 0.1413699 | 0 | 21 h 54 min |
| Closed during an auction | 0.1413699 | -849.858691 | 1,000 | 4 min |
| Frozen | 0.1413699 | -849.8816846 | 1,000, after the unfreeze | 20 h 52 min |
| Taken back | 0.1413699 | -849.8809133 | 0 | 20 h 2 min |

## Compared with plain Blend

On Blend, three things come together: the code is unchanged, the issuer never approves the pool, and a take-back spares the other loans. The price is capital: at least one USDC stays locked for every USDC borrowed.

If the debt has grown past the locked cash, whoever closes the loan adds the rest. The pool has to be set up for this market, so it cannot use USDC already in Blend's other pools. The issuer must approve our `cover` contract once, each loan's escrow (the contract that holds that loan), and anyone who is to receive the shares.

Closing during a freeze is not new by itself. A plain Blend borrower can already repay then, and in our test a loan with raw shares in Blend and the same locked cash cleared its debt too, as long as it did not also withdraw. What differs is where the shares are: [tested here](../SECURITY.md#raw-shares-with-the-same-cash).

## How to read the sources

We opened the links below again on 24 December 2026, and RedStone's research on 27 December. On 24 December we dropped three pages that refused us, with the one claim that rested on them. Figures keep the date they were read. Confidence labels: **P** = primary (API, on chain, official site), **S** = secondary (news or third party repeating a primary), **V** = vendor or interested party. Derived arithmetic is labelled. "Not found" means searched and not located; it is not proof of absence. The dated machine-readable appendix is [docs/market-evidence.json](market-evidence.json).

## 1. Who holds the shares today

The public Horizon holder scan run on 22 December 2026 ([scripts/market/holder_scan.py](../scripts/market/holder_scan.py), output [scripts/market/holder-scan-2026-12-22.json](../scripts/market/holder-scan-2026-12-22.json)) gives the current holder and signing facts. Anyone can rerun it.

| Asset on Stellar | What the ledger shows | What it means for a pilot | Source |
|---|---|---|---|
| **WisdomTree WTGX** (fund WTGXX) | Issuer `GDMBNMFJ3TRFLASJ6UGETFME3PJPNKPU24C7KFDBEBPQFG2CI6UC3JG6`, home domain `stellar.wisdomtree.com`; approval required, revocable and clawback all on. Horizon lists 30,444 accounts with a trustline: 1,225 authorized, 431 allowed only to maintain existing holdings, 28,788 unauthorized. Of the authorized accounts, 594 have a positive balance and the total is about 1.45 million units. **On 592 of the 594 funded accounts, the account's own key can approve a loan transaction by itself.** On 457 of those, two shared outside keys can also do it together. The other 135 have no outside key and hold about 456,000 shares. Balances are uneven: 25 accounts hold 10,000 shares or more, and the median is about 10. | **The right first target, though small** (about $1.45 million at $1.00 per share). Its accounts can sign with their own key, which BENJI accounts cannot. The issuer must still authorize each loan's escrow, and the ledger does not show who holds the keys. | Horizon scan, 22 Dec 2026 (P) |
| **Franklin Templeton BENJI** | Issuer `GBHNGLLIE3KWGKCHIKMHJ5HVZHYIK7WTBE4QF5PLAKL4CJGSEU7HZIW5`, home domain `www.franklintempleton.com`; approval required, revocable and clawback all on. Horizon lists 2,609 accounts with a trustline, 1,414 authorized accounts, 1,019 funded authorized accounts (plus one unauthorized account holding 25.2 units) and about 1.05 billion units. **None of the 1,019 funded authorized accounts can sign alone**: every funded account has master key weight 0 and the same 14 shared outside signer keys (ten with weight 3, four with weight 1). | **Scale, but the holder's own key cannot sign.** On every funded account that key has no signing power, and any one of ten shared outside keys can sign alone. Whoever runs those keys must agree before a BENJI pilot. | Horizon scan, 22 Dec 2026 (P) |
| **WisdomTree WTSY** (short-term Treasury fund) | Issuer `GB3ZUC7FGDEEBXY3BDEJWMPNGBFA66YRI4QQT6PBO3ZT6F33S7RL36VF`, all three flags on. Horizon lists 31,198 trustline accounts: 320 authorized, 107 allowed only to maintain existing holdings, 30,771 unauthorized; 64 funded accounts (47 authorized) hold about 1.02 million units, and one account holds 1,000,000. | Small authorized base, concentrated in one holder. | Horizon scan, 22 Dec 2026 (P) |
| **Spiko** (nine funds) | About $2.4 billion on Stellar at 19 Dec (rwa.xyz). Its tokens are Soroban contracts with their own permission manager and redemption manager, not classic issuer flags. One Stellar lending market lists six Spiko markets, all disabled. | **Real demand, needs an adapter.** Perihelion's current issuer checks call Stellar Asset Contract operations and do not work with Spiko's contracts. | [rwa.xyz](https://app.rwa.xyz/networks/stellar); [Spiko addresses](https://docs.spiko.io/documentation/tokenization/addresses/); [WhaleHub](https://whalehub.io/blog/spiko-stellar) (P/S) |

**Why WTGX first.** WisdomTree's [WTGXX FAQ](https://dataspanapi.wisdomtree.com/pdr/documents/WEBSITE_FUND_DETAILS/WDT/US/EN-US/WTGXX_3/) says the shares can be used as collateral in lending protocols. It also sets a 3:30 p.m. ET cut-off for same-day processing. WisdomTree Securities buys shares from its own inventory at any hour, currently without commission, so Perihelion has to show when borrowing beats selling: when the inventory runs out, the position is too large, or the holder wants to keep the shares. The fund's small size is a real limit on near-term revenue. Its advantage is that the account's own key can approve a loan on almost every funded account, and the issuer already controls access at token level.

**Why BENJI is not first.** Franklin's [Stellar case study](https://stellar.org/case-studies/franklin-templeton) explains that it chose token-level controls and that unauthorized wallets cannot receive BENJI. Those controls work here. The barrier is signing: in the 22 December scan, funded BENJI accounts share outside signer keys, so a holder cannot authorize a loan on its own. A crypto exchange offers stablecoin credit against Franklin's shares ([report](https://cointelegraph.com/news/bybit-accepts-franklin-templeton-tokenized-funds-trading-collateral)), and an SDF [case study](https://stellar.org/case-studies/nonco) describes a trading firm using BENJI as collateral for a derivatives trade. That shows demand, not a signing path.

**Spiko needs an adapter.** Spiko publishes [token, permission-manager and redemption-manager contracts](https://docs.spiko.io/documentation/tokenization/addresses/). A dedicated adapter that reads its permission manager and respects its redemption timing would be required, with tests, before any compatibility claim. None exists.

## 2. Market context and the Blend baseline

| Measure | Value | Date | Confidence | Source |
|---|---:|---|---|---|
| Tokenized real-world assets on Stellar, by the foundation's count | passed $6 billion on 17 December; $869 million at the start of 2026 | 24 Dec 2026 | V | [SDF year in review](https://stellar.org/blog/foundation-news/stellar-2026-year-in-review) |
| The same, by rwa.xyz's count of distributed assets | about $5.07 billion | 24 Dec 2026 | P | [rwa.xyz Stellar](https://app.rwa.xyz/networks/stellar) |
| RedStone distributed assets on Stellar | $3.56 billion | 16 Oct 2026 | V | [RedStone research](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/) |
| Posted as lending collateral | $4.2 million, about 0.1% (0.118% if divided) | 16 Oct 2026 | V | [RedStone research](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/) |
| Classic Stellar assets the issuer can take back | 97.8% of $1.16 billion | 16 Oct 2026 | V | [RedStone research](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/) |
| RWA value with no on-chain trading market | 83% | 16 Oct 2026 | V | [RedStone research](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/) |
| DefiLlama Blend Pools V2 (all versions) | about $90.9 million TVL; $12.6 million borrowed | 24 Dec 2026, DefiLlama's daily record at 00:00 UTC, read 30 Dec | P | [DefiLlama](https://api.llama.fi/protocol/blend-pools-v2) |
| Blend v2.1 main pool ("Fixed v2.1") | 13.7 million USDC supplied; 11.8 million USDC borrowed | 21 Dec 2026, ledger 66119302 | P | Pool `CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO`; [Blend deployments](https://docs.blend.capital/mainnet-deployments) |
| Blend pools that accept real-world assets | just above $2 million | Aug 2026 | V | [crypto.news](https://crypto.news/stellars-3b-rwa-market-faces-a-2m-defi-gap/) |
| CETES in Blend | about $10,000 in two pools | Oct 2026 | V | [RedStone research](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/) |
| Etherfuse Blend pool on Stellar mainnet | frozen by its admin (status 4) | 21 Dec 2026 | P | Pool `CDMAVJPFXPADND3YRL4BSM3AKZWCTFMX27GLLXCML3PD62HEQS5FPVAI`; read-only on-chain check ([Stellar Expert](https://stellar.expert/explorer/public/contract/CDMAVJPFXPADND3YRL4BSM3AKZWCTFMX27GLLXCML3PD62HEQS5FPVAI)) |
| RWA tokens visible in DefiLlama's Blend breakdown | about $8,800 combined (CETES about $8,200; TESOURO about $551) | 19 Dec 2026 | P | [DefiLlama](https://api.llama.fi/protocol/blend-pools-v2) |

The foundation's review names a tokenized fund share posted as collateral as a next step for Stellar. Pricing remains an acknowledged barrier: RedStone counts 47 Stellar price feeds, 18 SEP-40 compliant, and names pricing as a barrier to RWA collateral ([RedStone blog, August 2026](https://www.redstone.finance/blog/from-issuance-to-markets-pricing-rwas-on-stellar/)). Perihelion addresses liquidation and delivery; it has no production price guard yet. RedStone found none of the gated fund shares it checked, BENJI, Spiko's and WisdomTree's, held in a smart contract (16 October 2026).

**The August 2026 Blend incident and the v2.1 relaunch.** In August 2026 an exploit hit Blend's BLND and USDC liquidity pool (about $717,000; [report](https://pro.edgex.exchange/en-US/news/article/stellar-tvl-falls-after-blend-exploit)). DefiLlama shows the old v2 backstop falling from $2,997,391 on 25 August to $232 on 26 August ([old backstop](https://defillama.com/protocol/blend-backstop-v2)); the old backstop pool holds about 12 BLND and 0.02 USDC on chain. Blend's [discussion #64](https://github.com/blend-capital/blend-contracts-v2/discussions/64) and [mainnet deployments](https://docs.blend.capital/mainnet-deployments) describe the v2.1 relaunch. A read-only check on 21 December found:

- The **pool, factory and backstop wasm files are identical** in old v2, v2.1 and this repository's [`blend-wasm/SHA256SUMS`](../blend-wasm/SHA256SUMS). Compare the hashes with the live [pool](https://stellar.expert/explorer/public/contract/CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO), [factory](https://stellar.expert/explorer/public/contract/CACUXRNBUFV7BFPKUDLVJFQI6H7EHHNSJPOFJSCWJCYUUYMORM6C63AL) and [backstop](https://stellar.expert/explorer/public/contract/CCS4AZ5ORM6VLLPJTJUFRNXWBMHOO3L5WHHRPL2ZMILE35ZDMQFHOQMJ). Perihelion itself is not on mainnet. Perihelion handles gated shares without changing Blend's code.
- The main v2.1 pool ("Fixed v2.1") is active with 13.7 million USDC supplied, 11.8 million USDC borrowed and a backstop worth about $105,600 (read-only on-chain check, 21 December 2026). The old v2 main pool ("Fixed") is on ice with 10.1 million USDC sitting idle ([DefiLlama](https://api.llama.fi/protocol/blend-pools-v2)).
- The v2.1 reward zone showed no tokenized-asset pool on 21 December. This checked the reward zone, not every pool the factory may have created.
- Two deployment notes: the v2.1 liquidity-pool token file differs from the one this repo pins, and this repo bundles Comet V1 (`blend-wasm/SHA256SUMS`), the version behind the August incident. Blend v2.1 uses Comet v1.1. A new deployment should use Comet v1.1; this checkout's deployment scripts have not been switched.

**Why now, why Stellar.**

- **Stellar has freeze and clawback in the ledger itself.** An issuer can stop a transfer or take shares back from any holder, including a lending pool. This is native, testable, and the reason a permissionless pool cannot safely take raw gated shares.
- **Institutional repo already runs on Stellar.** [SDF](https://stellar.org/press/stellar-development-foundation-makes-strategic-investment-in-ascend-to-accelerate-compliant-rwa-infrastructure-development), [Securities Finance Times](https://www.securitiesfinancetimes.com/securitieslendingnews/repoarticle.php?article_id=229094) and [Dealroom](https://dealroom.co/news/165429-first-institutional-repo-on-stellar-runs-72-automated-rolls-at-3-98/) report a repo trade by a Stellar trading firm from October 2026: 72 hourly rolls over a weekend at 3.98% with a 98% maximum loan-to-value, against USDM1, a sovereign bond rather than fund shares. The firm's CEO says seven further trades followed and that it has also done a money-market-fund repo; sizes are not public. That 3.98% is the price to beat.
- **The pain is described by others.** SDF's [Meridian 2026 briefing](https://stellar.org/blog/foundation-news/meridian-2026-institutional-briefing) records a State Street executive saying that posting fund shares rather than redeeming them spares managers from selling into a stressed market. A stage demo used two tokenized money-market funds as repo collateral, one of them WisdomTree's. Over $2 billion was redeemed on Stellar in 2025 with a median wait above a day, and more than 40% of Spiko's instant redemptions across its platform fall on evenings, nights or weekends. SDF notes that speakers' figures are unverified. The same briefing gives a median redemption of about $2,000, which is counter-evidence: one manual issuer approval per loan cannot scale to that ticket size.
- **Institutions already borrow against these shares.** A crypto exchange (September 2026) offers stablecoin credit against Franklin's tokenized shares ([Cointelegraph](https://cointelegraph.com/news/bybit-accepts-franklin-templeton-tokenized-funds-trading-collateral)). No volumes are published. SG-Forge has approval to remove the permission layer from its euro stablecoin, which is counter-evidence that not every issuer wants gating.
- **The Blend community is debating this.** In June 2026 a lending protocol on Stellar proposed permissioned pools inside a new Blend version ([discussion #55](https://github.com/blend-capital/blend-contracts-v2/discussions/55)). At the same month's Stellar town hall another builder argued that such logic belongs in protocols built on top of a minimal Blend ([summary](https://lumenloop.com/media/stellar-global-town-hall-6-26-2026)). Two teams have since launched Blend forks; Perihelion is working evidence for the build-on-top route. Separately, [a tokenization platform's Stellar launch release](https://stellar.org/press/centrifuge-brings-derwa-to-stellar-launching-with-usd20m-into-dejtrsy-and-dejaaa) names Blend as a day-one partner for its fund tokens; it does not say whether those tokens are permissioned.

## 3. How Perihelion answers it

Perihelion keeps Blend v2 unmodified and puts the permission boundary in a restricted receipt token, NOTE. In short (code details in [docs/reference-architecture.md](reference-architecture.md) and [docs/integration.md](integration.md)):

1. **The buyer's cash is locked before the loan opens**, in a contract for that loan alone, outside Blend. Only the buyer can cancel, and only before the loan opens.
2. **NOTE is the only collateral Blend sees.** It is a receipt for the shares, moves only between the pool and registered holders, and cannot be borrowed.
3. **A liquidation bidder can win an auction but not take the shares** until the issuer approves it. It then redeems its NOTE after a delay of about one day.

The issuer keeps its token-level approval, freeze and clawback controls over shares in escrows and in the cover's pooled balance. A clawback on one loan does not touch other borrowers or buyers (`clawback_on_one_loan_is_isolated`), and orphaned-NOTE holders share a pooled clawback loss pro rata (`cover_clawback_loss_is_shared_pro_rata`). On settlement, the buyer's cash repays Blend and the buyer can claim the remaining shares if the issuer authorizes it.

## 4. Counter-evidence, risks and next steps

- **The demand evidence is indirect.** It comes from other people's products and statements. No borrower, dealer or lender has joined either, and there is no letter of intent. WTGX is small, BENJI needs outside signers and Spiko needs an adapter.
- **Pricing and permissioned liquidation are both named barriers.** Perihelion handles the exit; it has no production price guard. Local tests use a mock oracle that the team controls. An oracle attack took over $10 million from one pool on Blend in February 2026 ([RedStone](https://www.redstone.finance/research/next-phase-rwa-stellar-2026/)); the funds were later returned ([Stellar blog](https://stellar.org/blog/ecosystem/what-the-defi-is-happening-on-stellar)).
- **Capital and the buyer's economics.** One reserve backs one loan. In our example (terms of 23 December 2026) 860 + 850 USDC stand behind an 850 USDC loan, about 2.01 USDC per USDC borrowed before backstop capital. The core contracts charge no fee and pay the reserve buyer nothing on repayment; the paid quote is the separate contract described at the top. Each loan needs its own reserve, and our pool cannot reach the USDC already in Blend v2.1's pools. For 30 days our example fee is only 0.71 USDC more than an equal direct loan would earn at an illustrative 5% a year, so a desk that does not want the shares would usually lend directly. See [docs/pilot.md](pilot.md).
- **A late auction fill can cost Blend's backstop.** If someone fills part of a liquidation auction before the loan is settled, Blend can move residual debt to its backstop as bad debt, a loss for Blend's backstop depositors once the bad-debt auction runs. The buyer's cash is capped, and the buyer can gain on that path. A keeper that settles first avoids it. The keeper has run on a local network and closed a loan on public testnet.
- **Lenders share the pool with strangers.** USDC is both collateral and debt in our pool, so a stranger can default on purpose, empty the backstop and take part of the lenders' money. Covered loans that are already open still close, but new ones stop. Only someone who bids on that position in time prevents it, and our keeper does not. [SECURITY.md](../SECURITY.md#operational-and-issuer-limits) has the tests.
- **Issuer control is a gate.** The issuer must authorize the cover once and each loan escrow once, and can freeze or claw back shares at any time. Delivery to a buyer can wait until the issuer authorizes it and backing is available. A clawback leaves the buyer with whatever cash remains and no shares.
- **Limits that stay in every pilot.** After a take-back, empty NOTE still counts as Blend collateral until borrowing is switched off. Whoever can queue half the backstop, or empty it, can block exits for a live auction from ledger 201 to 499. No outside security audit and no human audit has been done; AI agents reviewed the code twice, and it has changed since. [SECURITY.md](../SECURITY.md#known-limits) lists the rest.
- **The market we run is a testnet demonstration.** It is [live on public testnet](testnet/covered-market.md) with test assets, a mock price and our own accounts. Covered loans have run on it, among them one repaid, one closed after a liquidation auction, one frozen and one taken back. The dealer exit and the valuation guard are local experiments, and the guard is advisory and can be bypassed.

**Next steps.** (1) Approach WisdomTree about WTGX with the pilot questions in [docs/pilot.md](pilot.md), and separately ask a dealer or WisdomTree's own dealer what it would charge to be the reserve buyer. (2) Bring BENJI's outside signers into a conversation only after a smaller pilot works. (3) Add a guarded production price feed and deploy and verify the keeper. (4) Obtain an outside security audit and switch the deployment scripts to Comet v1.1.

## Sources

**Holder scan and Stellar assets**
- Horizon holder scan, output dated 22 December 2026: [scripts/market/holder-scan-2026-12-22.json](../scripts/market/holder-scan-2026-12-22.json); script [scripts/market/holder_scan.py](../scripts/market/holder_scan.py); source `https://horizon.stellar.org/accounts?asset=CODE:ISSUER`
- Stellar issuer metadata: https://stellar.wisdomtree.com/.well-known/stellar.toml
- rwa.xyz Stellar: https://app.rwa.xyz/networks/stellar (24 Dec 2026)
- Stellar.expert assets: https://api.stellar.expert/explorer/public/asset?search=WTGX and `?search=BENJI` (19 Dec 2026)
- Franklin Templeton case study: https://stellar.org/case-studies/franklin-templeton; case study of BENJI as derivatives collateral: https://stellar.org/case-studies/nonco
- Spiko addresses: https://docs.spiko.io/documentation/tokenization/addresses/; Spiko transfers: https://docs.spiko.io/documentation/tokenization/transfers/; Spiko token code: https://github.com/spiko-tech/stellar-contracts/blob/main/contracts/token/src/contract.rs
- WhaleHub on Spiko markets on Stellar: https://whalehub.io/blog/spiko-stellar
- WisdomTree WTGXX FAQ: https://dataspanapi.wisdomtree.com/pdr/documents/WEBSITE_FUND_DETAILS/WDT/US/EN-US/WTGXX_3/ (read 24 Dec 2026)

**Blend and other lending protocols on Stellar**
- Blend mainnet deployments: https://docs.blend.capital/mainnet-deployments
- Blend v2 contracts: https://github.com/blend-capital/blend-contracts-v2; `pool/src/pool/config.rs` (setup reserve rule); [discussion #55](https://github.com/blend-capital/blend-contracts-v2/discussions/55); [discussion #64](https://github.com/blend-capital/blend-contracts-v2/discussions/64)
- August 2026 incident: https://pro.edgex.exchange/en-US/news/article/stellar-tvl-falls-after-blend-exploit; old backstop: https://defillama.com/protocol/blend-backstop-v2
- DefiLlama, 21 Dec 2026 (Blend Pools V2 also 24 Dec, from its daily history): Blend Pools V2 https://api.llama.fi/protocol/blend-pools-v2; other lending protocols https://defillama.com/protocol/blnt-v3, https://defillama.com/protocol/templar-precept, https://api.llama.fi/protocol/templar-lending and https://api.llama.fi/protocol/aave-horizon-rwa
- A Blend fork: https://github.com/BLNT-Protocol/blnt-contracts-v3; https://github.com/BLNT-Protocol/blnt-contracts-v3/blob/main/docs/V2_V3_SECURITY_COMPARISON.md; https://github.com/BLNT-Protocol/blnt-contracts-v3/blob/main/docs/WHITEPAPER.md
- Another Blend fork: https://github.com/Templar-Protocol/precept; https://github.com/Templar-Protocol/precept/blob/main/docs/official-markets.md; its audit is in the repo `audits/`
- Stellar town hall summary: https://lumenloop.com/media/stellar-global-town-hall-6-26-2026
- VALTS launch release, 15 October 2026 (full copy; the original is on Business Wire): https://www.crypto-reporter.com/newsfeed/victory-park-capital-and-tradable-launch-valts-tokenizing-access-to-asset-backed-credit-132476/
- CRDT launch release, September 2025: https://ir.wisdomtree.com/news-events/press-releases/detail/755/wisdomtree-brings-private-credit-onchain-with-the-launch-of
- Tokenization platform's Stellar launch release: https://stellar.org/press/centrifuge-brings-derwa-to-stellar-launching-with-usd20m-into-dejtrsy-and-dejaaa

**Demand, pricing and alternatives**
- SDF year in review, December 2026: https://stellar.org/blog/foundation-news/stellar-2026-year-in-review
- RedStone research, 16 Oct 2026: https://www.redstone.finance/research/next-phase-rwa-stellar-2026/
- RedStone blog, Aug 2026: https://www.redstone.finance/blog/from-issuance-to-markets-pricing-rwas-on-stellar/
- SDF Meridian 2026 briefing: https://stellar.org/blog/foundation-news/meridian-2026-institutional-briefing
- SDF investment in the repo firm: https://stellar.org/press/stellar-development-foundation-makes-strategic-investment-in-ascend-to-accelerate-compliant-rwa-infrastructure-development; Securities Finance Times repo article: https://www.securitiesfinancetimes.com/securitieslendingnews/repoarticle.php?article_id=229094; Dealroom: https://dealroom.co/news/165429-first-institutional-repo-on-stellar-runs-72-automated-rolls-at-3-98/
- Exchange credit against Franklin Templeton shares: https://cointelegraph.com/news/bybit-accepts-franklin-templeton-tokenized-funds-trading-collateral
- Stellar DeFi context: https://stellar.org/blog/ecosystem/what-the-defi-is-happening-on-stellar
- Other lending markets for permissioned assets: https://aave.com/docs/aave-v3/horizon; https://euler.finance/blog/building-lending-markets-for-permissioned-assets-with-securitize; https://docs.fluxfinance.com/protocol/liquidations
- The Block RWA collateral research: https://www.theblock.co/research/tokenization/rwas-as-collateral-the-new-primitive-411461
